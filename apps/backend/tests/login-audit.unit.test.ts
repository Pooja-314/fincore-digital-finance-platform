import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { hashPassword } from '../src/lib/crypto.js';
import { createUnitApp, UNIT_USER_ID } from './helpers/unit-app.js';

const EMAIL = 'someone.private@fincore.example';
const GUESS = 'Guessed-Password-4711';
const correctHash = await hashPassword('The-Correct-Value-0815');

const findUser = vi.fn();
const createAudit = vi.fn();
const createSession = vi.fn();
const prisma = {
  authUser: { findUnique: findUser },
  auditEvent: { create: createAudit },
  refreshSession: { create: createSession },
  $transaction: (work: (tx: unknown) => Promise<unknown>) => work(prisma),
};

function user(isActive: boolean): unknown {
  return {
    id: UNIT_USER_ID,
    email: EMAIL,
    passwordHash: correctHash,
    role: 'CUSTOMER',
    customerId: null,
    isActive,
    createdAt: new Date(),
  };
}

// A fresh app per request, so the login rate limiter does not interfere.
async function logIn(password: string): Promise<{ status: number; body: unknown }> {
  return request(createUnitApp(prisma)).post('/api/v1/auth/login').send({ email: EMAIL, password });
}

describe('failed login auditing without a database', () => {
  beforeEach(() => {
    findUser.mockReset();
    createAudit.mockReset().mockResolvedValue({});
    createSession.mockReset().mockResolvedValue({});
  });

  it.each([
    ['UNKNOWN_ACCOUNT', null, null],
    ['INACTIVE_ACCOUNT', user(false), UNIT_USER_ID],
    ['WRONG_PASSWORD', user(true), UNIT_USER_ID],
  ])('records %s without the email or password', async (reason, record, actorId) => {
    findUser.mockResolvedValue(record);
    const response = await logIn(GUESS);

    expect(response.status).toBe(401);
    expect(createAudit).toHaveBeenCalledTimes(1);
    expect(createAudit.mock.calls[0]?.[0]).toMatchObject({
      data: { action: 'AUTH_LOGIN_FAILED', actorId, metadata: { reason } },
    });
    const written = JSON.stringify(createAudit.mock.calls);
    expect(written).not.toContain(GUESS);
    expect(written).not.toContain(EMAIL);
    expect(createSession).not.toHaveBeenCalled();
  });

  it('gives the same answer whichever way the login failed', async () => {
    const answers = [];
    for (const record of [null, user(false), user(true)]) {
      findUser.mockResolvedValue(record);
      const { status, body } = await logIn(GUESS);
      const { code, message } = (body as { error: { code: string; message: string } }).error;
      answers.push(`${String(status)} ${code} ${message}`);
    }
    expect(new Set(answers).size).toBe(1);
  });

  it('rejects an inactive account even with the correct password', async () => {
    findUser.mockResolvedValue(user(false));
    expect((await logIn('The-Correct-Value-0815')).status).toBe(401);
  });

  it('still answers 401 when the audit record cannot be written', async () => {
    findUser.mockResolvedValue(user(true));
    createAudit.mockRejectedValue(new Error('database unavailable'));
    expect((await logIn(GUESS)).status).toBe(401);
  });

  it('does not record a successful login as failed', async () => {
    findUser.mockResolvedValue(user(true));
    expect((await logIn('The-Correct-Value-0815')).status).toBe(200);
    expect(JSON.stringify(createAudit.mock.calls)).toContain('AUTH_LOGIN_SUCCEEDED');
    expect(JSON.stringify(createAudit.mock.calls)).not.toContain('AUTH_LOGIN_FAILED');
  });
});
