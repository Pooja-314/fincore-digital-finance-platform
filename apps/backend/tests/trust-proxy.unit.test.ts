import { type PrismaClient } from '@prisma/client';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config/env.js';

/**
 * Proxy trust decides req.ip, which keys the login rate limiter (5 attempts per 15 minutes
 * per client) and is written to failed-login audit events. Database-free: Prisma is a stub.
 */
const baseEnv = {
  NODE_ENV: 'test',
  LOG_LEVEL: 'error',
  DATABASE_URL: 'postgresql://user:unused@127.0.0.1:1/fincore_test',
  JWT_ACCESS_SECRET: 'test_access_secret_32_characters_long_unit_app_01',
  JWT_REFRESH_SECRET: 'test_refresh_secret_32_characters_long_unit_app_02',
  PAYMENT_WEBHOOK_SECRET: 'test_webhook_signing_secret_at_least_32_chars_unit_app',
};

const auditCreate = vi.fn();
const prisma = {
  authUser: { findUnique: vi.fn().mockResolvedValue(null) },
  auditEvent: { create: auditCreate },
} as unknown as PrismaClient;

beforeEach(() => {
  auditCreate.mockReset().mockResolvedValue({});
});

function appWith(extra: Record<string, string> = {}) {
  return createApp({ prisma, config: loadConfig({ ...baseEnv, ...extra }) });
}

/** An invalid body: the limiter counts the attempt, then validation answers 400 without Prisma. */
function attempt(app: ReturnType<typeof appWith>, forwardedFor?: string) {
  const req = request(app).post('/api/v1/auth/login').send({});
  return forwardedFor ? req.set('X-Forwarded-For', forwardedFor) : req;
}

async function attempts(app: ReturnType<typeof appWith>, count: number, forwardedFor?: string) {
  const statuses: number[] = [];
  for (let i = 0; i < count; i += 1) statuses.push((await attempt(app, forwardedFor)).status);
  return statuses;
}

async function auditedIp(app: ReturnType<typeof appWith>, forwardedFor: string | string[]) {
  const res = await request(app)
    .post('/api/v1/auth/login')
    // superagent sends an array as repeated header lines; its typings only declare that for Cookie.
    .set('X-Forwarded-For', forwardedFor as string)
    .send({ email: 'nobody@fincore.example', password: 'wrong-password' });
  expect(res.status).toBe(401);
  const call = auditCreate.mock.calls.at(-1)?.[0] as {
    data: { action: string; metadata: { ipAddress: string | null } };
  };
  expect(call.data.action).toBe('AUTH_LOGIN_FAILED');
  return call.data.metadata.ipAddress;
}

describe('TRUST_PROXY configuration', () => {
  it('defaults to trusting no proxy', () => {
    expect(loadConfig(baseEnv).TRUST_PROXY).toBe(false);
    expect(loadConfig({ ...baseEnv, TRUST_PROXY: 'false' }).TRUST_PROXY).toBe(false);
    expect(loadConfig({ ...baseEnv, TRUST_PROXY: '' }).TRUST_PROXY).toBe(false);
  });

  it('accepts an explicit hop count', () => {
    expect(loadConfig({ ...baseEnv, TRUST_PROXY: '1' }).TRUST_PROXY).toBe(1);
    expect(loadConfig({ ...baseEnv, TRUST_PROXY: ' 2 ' }).TRUST_PROXY).toBe(2);
  });

  it.each(['true', 'TRUE', '0', '4', '-1', '1.5', '01', 'loopback', '10.0.0.0/8', '1,2', 'yes'])(
    'rejects %s at startup',
    (value) => {
      expect(() => loadConfig({ ...baseEnv, TRUST_PROXY: value })).toThrow(/TRUST_PROXY/);
    },
  );
});

describe('client address with the default (no proxy trusted)', () => {
  it('ignores X-Forwarded-For, so a forged header cannot escape the login limit', async () => {
    const app = appWith();
    const statuses = [];
    for (let i = 0; i < 6; i += 1) {
      statuses.push((await attempt(app, `198.51.100.${String(i + 1)}`)).status);
    }
    expect(statuses).toEqual([400, 400, 400, 400, 400, 429]);
  });

  it('audits the socket address, not the forwarded one', async () => {
    const ip = await auditedIp(appWith(), '198.51.100.20');
    expect(ip).not.toContain('198.51.100.20');
    expect(ip).toMatch(/127\.0\.0\.1|::1/);
  });
});

describe('client address behind one trusted proxy (generic single proxy)', () => {
  it('uses the address the proxy appended, ignoring client-supplied entries', async () => {
    const app = appWith({ TRUST_PROXY: '1' });
    expect(await auditedIp(app, '203.0.113.10')).toBe('203.0.113.10');
    expect(await auditedIp(app, '6.6.6.6, 203.0.113.11')).toBe('203.0.113.11');
  });

  it('keeps five attempts per 15 minutes per client, in independent buckets', async () => {
    const app = appWith({ TRUST_PROXY: '1' });
    expect(await attempts(app, 6, '203.0.113.21')).toEqual([400, 400, 400, 400, 400, 429]);
    // A different client behind the same proxy is unaffected.
    expect(await attempts(app, 5, '203.0.113.22')).toEqual([400, 400, 400, 400, 400]);
    // A blocked client cannot reset its bucket by prepending a forged address.
    expect((await attempt(app, '192.0.2.99, 203.0.113.21')).status).toBe(429);
    // Without the header, requests are keyed by the proxy's own address.
    expect((await attempt(app)).status).toBe(400);
  });
});

/**
 * SIMULATED two-proxy chain. Render does not document its X-Forwarded-For format or hop count;
 * community reports describe "<client-supplied>, <client>, <edge proxy>" plus Render's load
 * balancer as the socket. These tests check Express's behaviour for that shape only. They do
 * not confirm Render's real hop count, which must be verified on the deployed service.
 * The supertest socket (127.0.0.1) stands in for the load balancer.
 */
describe('simulated two-proxy chain (TRUST_PROXY=2)', () => {
  const EDGE = '104.16.0.1';

  it('resolves the client just left of the edge proxy, in audits and the limiter', async () => {
    const app = appWith({ TRUST_PROXY: '2' });
    expect(await auditedIp(app, `203.0.113.50, ${EDGE}`)).toBe('203.0.113.50');
    expect(await attempts(app, 6, `203.0.113.51, ${EDGE}`)).toEqual([400, 400, 400, 400, 400, 429]);
  });

  it('ignores attacker-supplied entries, and rotating them does not reset the bucket', async () => {
    const app = appWith({ TRUST_PROXY: '2' });
    expect(await auditedIp(app, `6.6.6.6, 203.0.113.60, ${EDGE}`)).toBe('203.0.113.60');
    const statuses = [];
    for (let i = 0; i < 6; i += 1) {
      statuses.push(
        (await attempt(app, `198.51.100.${String(i + 1)}, 203.0.113.61, ${EDGE}`)).status,
      );
    }
    expect(statuses).toEqual([400, 400, 400, 400, 400, 429]);
  });

  it('gives two clients behind the same edge proxy independent buckets', async () => {
    const app = appWith({ TRUST_PROXY: '2' });
    expect(await attempts(app, 6, `203.0.113.70, ${EDGE}`)).toEqual([400, 400, 400, 400, 400, 429]);
    expect(await attempts(app, 5, `203.0.113.71, ${EDGE}`)).toEqual([400, 400, 400, 400, 400]);
  });

  it('treats a separately sent X-Forwarded-For header line as part of one list', async () => {
    const app = appWith({ TRUST_PROXY: '2' });
    expect(await auditedIp(app, ['6.6.6.6', `203.0.113.80, ${EDGE}`])).toBe('203.0.113.80');
  });
});

describe('misconfigured hop counts on the simulated two-proxy chain', () => {
  const EDGE = '104.16.0.1';

  it('too low (1): the edge proxy becomes the client, so users share one bucket', async () => {
    expect(await auditedIp(appWith({ TRUST_PROXY: '1' }), `203.0.113.90, ${EDGE}`)).toBe(EDGE);
    const app = appWith({ TRUST_PROXY: '1' });
    expect(await attempts(app, 5, `203.0.113.91, ${EDGE}`)).toEqual([400, 400, 400, 400, 400]);
    // A different user through the same edge is blocked: availability failure, not a bypass.
    expect((await attempt(app, `203.0.113.92, ${EDGE}`)).status).toBe(429);
  });

  it('too high (3): the attacker-supplied entry becomes the client, so the limit is bypassed', async () => {
    const app = appWith({ TRUST_PROXY: '3' });
    expect(await auditedIp(app, `6.6.6.6, 203.0.113.95, ${EDGE}`)).toBe('6.6.6.6');
    const statuses = [];
    for (let i = 0; i < 6; i += 1) {
      statuses.push(
        (await attempt(app, `198.51.100.${String(i + 1)}, 203.0.113.96, ${EDGE}`)).status,
      );
    }
    expect(statuses).toEqual([400, 400, 400, 400, 400, 400]);
  });
});
