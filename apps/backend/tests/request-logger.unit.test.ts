import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toLoggablePath } from '../src/middleware/request-logger.js';
import { createUnitApp, UNIT_USER_ID, unitBearer } from './helpers/unit-app.js';

const findUser = vi.fn();
const app = createUnitApp({ authUser: { findUnique: findUser } });
const lines: string[] = [];

function requestLines(): Record<string, unknown>[] {
  return lines
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((entry) => entry.event === 'http_request');
}

async function waitForRequestLine(): Promise<Record<string, unknown>> {
  await vi.waitFor(() => {
    expect(requestLines().length).toBeGreaterThan(0);
  });
  return requestLines()[0] ?? {};
}

describe('request logging without a database', () => {
  beforeEach(() => {
    lines.length = 0;
    findUser.mockReset().mockResolvedValue(null);
    // The logger is quiet under NODE_ENV=test.
    vi.stubEnv('NODE_ENV', 'development');
    const capture = (line: unknown): void => {
      lines.push(String(line));
    };
    vi.spyOn(console, 'log').mockImplementation(capture);
    vi.spyOn(console, 'error').mockImplementation(capture);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('logs one line with the outcome and correlation ID', async () => {
    const response = await request(app)
      .get('/api/v1/accounts')
      .set('X-Correlation-Id', 'corr-request-log');
    expect(response.status).toBe(401);
    expect(await waitForRequestLine()).toMatchObject({
      level: 'warn',
      method: 'GET',
      path: '/api/v1/accounts',
      statusCode: 401,
      correlationId: 'corr-request-log',
      userId: null,
    });
    expect(requestLines()).toHaveLength(1);
  });

  it('identifies the signed-in user by internal ID and role only', async () => {
    findUser.mockResolvedValue({
      id: UNIT_USER_ID,
      email: 'private.person@fincore.example',
      role: 'CUSTOMER',
      customerId: null,
      isActive: true,
    });
    await request(app).get('/api/v1/accounts').set('Authorization', unitBearer('CUSTOMER', null));
    expect(await waitForRequestLine()).toMatchObject({ userId: UNIT_USER_ID, role: 'CUSTOMER' });
    expect(lines.join('\n')).not.toContain('private.person');
  });

  it('never logs credentials, tokens, bodies, query strings or resource IDs', async () => {
    const account = '99999999-9999-4999-8999-999999999999';
    const token = unitBearer('CUSTOMER', null);
    await request(app)
      .post(`/api/v1/transfers/${account}/reverse?access_token=query-secret`)
      .set('Authorization', token)
      .set('Idempotency-Key', 'private-idempotency-key')
      .send({ password: 'body-secret', amountMinor: '987654321' });
    const line = await waitForRequestLine();
    expect(line.path).toBe('/api/v1/transfers/:value/reverse');

    const everything = lines.join('\n');
    for (const secret of [
      token.slice('Bearer '.length),
      account,
      'query-secret',
      'body-secret',
      '987654321',
      'private-idempotency-key',
    ]) {
      expect(everything).not.toContain(secret);
    }
  });

  it('logs malformed JSON requests without echoing them', async () => {
    const response = await request(app)
      .post('/api/v1/auth/login')
      .set('Content-Type', 'application/json')
      .send('{"password":"broken-secret"');
    expect(response.status).toBe(400);
    expect(await waitForRequestLine()).toMatchObject({ statusCode: 400 });
    expect(lines.join('\n')).not.toContain('broken-secret');
  });

  it('does not log the message of an unexpected error, which may contain data', async () => {
    findUser.mockRejectedValue(new Error('query failed for passwordHash=scrypt:leaked-hash'));
    const response = await request(app)
      .get('/api/v1/accounts')
      .set('Authorization', unitBearer('CUSTOMER', null));
    expect(response.status).toBe(500);
    await waitForRequestLine();
    const everything = lines.join('\n');
    expect(everything).toContain('unhandled_api_error');
    expect(everything).toContain('stackFrames');
    expect(everything).not.toContain('leaked-hash');
    expect(response.text).not.toContain('leaked-hash');
  });

  it('stays quiet for successful health probes', async () => {
    await request(app).get('/health').expect(200);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(requestLines()).toHaveLength(0);
  });

  it.each([
    ['/api/v1/accounts?x=1', '/api/v1/accounts'],
    ['/api/v1/accounts/0b5c/ledger-entries', '/api/v1/accounts/:value/ledger-entries'],
    ['/someone@example.com', '/:value'],
    ['/API/%2e%2e/etc', '/:value/:value/etc'],
    ['/', '/'],
  ])('reduces %s to %s', (url, expected) => {
    expect(toLoggablePath(url)).toBe(expected);
  });
});
