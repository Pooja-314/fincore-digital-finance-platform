import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { type AddressInfo } from 'node:net';
import { type PrismaClient } from '@prisma/client';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config/env.js';
import { UNIT_USER_ID, unitBearer } from './helpers/unit-app.js';

/** The assistant proxy on a stand-in Prisma client and a local fake analytics service. */
const baseEnv = {
  NODE_ENV: 'test',
  LOG_LEVEL: 'error',
  DATABASE_URL: 'postgresql://user:unused@127.0.0.1:1/fincore_test',
  JWT_ACCESS_SECRET: 'test_access_secret_32_characters_long_unit_app_01',
  JWT_REFRESH_SECRET: 'test_refresh_secret_32_characters_long_unit_app_02',
  PAYMENT_WEBHOOK_SECRET: 'test_webhook_signing_secret_at_least_32_chars_unit_app',
};
interface ErrorBody {
  error: { code: string };
}
const findUser = vi.fn();
const prisma = { authUser: { findUnique: findUser } } as unknown as PrismaClient;

const answer = {
  answer: 'Transfers need an Idempotency-Key. [1]',
  provider: 'mock',
  citations: [{ id: 1, source: 'docs/architecture/x.md', heading: 'Endpoints', excerpt: 'e' }],
  tool_calls: [],
};
let upstreamStatus = 200;
let upstreamBody: unknown = answer;
const received: { headers: IncomingHttpHeaders; body: string }[] = [];
let server: Server;
let analyticsUrl = '';

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString()));
    req.on('end', () => {
      received.push({ headers: req.headers, body });
      res.writeHead(upstreamStatus, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(upstreamBody));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  analyticsUrl = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  received.length = 0;
  upstreamStatus = 200;
  upstreamBody = answer;
  findUser.mockResolvedValue({
    id: UNIT_USER_ID,
    email: 'unit@fincore.example',
    role: 'CUSTOMER',
    customerId: '22222222-2222-4222-8222-222222222222',
    isActive: true,
  });
});

function appWith(extra: Record<string, string> = {}) {
  return createApp({ prisma, config: loadConfig({ ...baseEnv, ...extra }) });
}
const configured = () =>
  appWith({ ANALYTICS_SERVICE_URL: analyticsUrl, INTERNAL_SERVICE_TOKEN: 'internal-test-token' });
const bearer = unitBearer('CUSTOMER', null);

describe('POST /api/v1/assistant/chat', () => {
  it('requires a login', async () => {
    const res = await request(configured()).post('/api/v1/assistant/chat').send({ question: 'q' });
    expect(res.status).toBe(401);
    expect(received).toHaveLength(0);
  });

  it('forwards the question with the internal token and the caller’s own bearer token', async () => {
    const res = await request(configured())
      .post('/api/v1/assistant/chat')
      .set('Authorization', bearer)
      .send({ question: '  How are transfers idempotent?  ' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ data: answer });
    expect(received).toHaveLength(1);
    expect(received[0]?.headers['x-internal-service-token']).toBe('internal-test-token');
    expect(received[0]?.headers['x-user-authorization']).toBe(bearer);
    expect(JSON.parse(received[0]?.body ?? '')).toEqual({
      question: 'How are transfers idempotent?',
    });
  });

  it('rejects invalid questions before calling the assistant', async () => {
    for (const body of [
      {},
      { question: '' },
      { question: 'x'.repeat(1001) },
      { question: 'q', x: 1 },
    ]) {
      const res = await request(configured())
        .post('/api/v1/assistant/chat')
        .set('Authorization', bearer)
        .send(body);
      expect(res.status).toBe(400);
    }
    expect(received).toHaveLength(0);
  });

  it('returns 503 when the assistant is not configured', async () => {
    const res = await request(appWith())
      .post('/api/v1/assistant/chat')
      .set('Authorization', bearer)
      .send({ question: 'q' });
    expect(res.status).toBe(503);
    expect((res.body as ErrorBody).error.code).toBe('ASSISTANT_NOT_CONFIGURED');
  });

  it.each([
    ['an upstream error', 502, { detail: 'Assistant language model is unavailable' }],
    ['a malformed upstream answer', 200, { answer: 1 }],
  ])('returns 502 on %s without leaking upstream details', async (_name, status, body) => {
    upstreamStatus = status;
    upstreamBody = body;
    const res = await request(configured())
      .post('/api/v1/assistant/chat')
      .set('Authorization', bearer)
      .send({ question: 'q' });
    expect(res.status).toBe(502);
    expect((res.body as ErrorBody).error.code).toBe('ASSISTANT_UNAVAILABLE');
    expect(JSON.stringify(res.body)).not.toContain('language model');
  });

  it('returns 502 when the analytics service is unreachable', async () => {
    const res = await request(
      appWith({ ANALYTICS_SERVICE_URL: 'http://127.0.0.1:9', INTERNAL_SERVICE_TOKEN: 't' }),
    )
      .post('/api/v1/assistant/chat')
      .set('Authorization', bearer)
      .send({ question: 'q' });
    expect(res.status).toBe(502);
  });
});
