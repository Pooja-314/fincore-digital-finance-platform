import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { hashPassword, sha256Hex } from '../src/lib/crypto.js';
import { createUnitApp } from './helpers/unit-app.js';

/** Runs the real login, refresh and logout code on an in-memory session table. */
interface Session {
  id: string;
  userId: string;
  tokenHash: string;
  familyId: string;
  expiresAt: Date;
  revokedAt: Date | null;
}
interface TokenBody {
  data: { tokens: { refreshToken: string } };
}

const PASSWORD = `Aa1!${randomUUID()}`;
const passwordHash = await hashPassword(PASSWORD);
const users = ['a', 'b'].map((name) => ({
  id: randomUUID(),
  email: `logout.${name}@fincore.example`,
  passwordHash,
  role: 'CUSTOMER',
  customerId: randomUUID(),
  isActive: true,
  createdAt: new Date(),
}));

let sessions: Session[] = [];
const audit = vi.fn().mockResolvedValue({});
const prisma = {
  authUser: {
    findUnique: ({ where }: { where: { id?: string; email?: string } }) =>
      Promise.resolve(
        users.find((user) => user.id === where.id || user.email === where.email) ?? null,
      ),
  },
  auditEvent: { create: audit },
  refreshSession: {
    create: ({ data }: { data: Omit<Session, 'id' | 'revokedAt'> }) => {
      const session = { ...data, id: randomUUID(), revokedAt: null };
      sessions.push(session);
      return Promise.resolve(session);
    },
    findUnique: ({ where }: { where: { tokenHash: string } }) => {
      const session = sessions.find(({ tokenHash }) => tokenHash === where.tokenHash);
      return Promise.resolve(session ? { ...session, user: { role: 'CUSTOMER' } } : null);
    },
    update: ({ where, data }: { where: { id: string }; data: Partial<Session> }) => {
      const session = sessions.find(({ id }) => id === where.id);
      return Promise.resolve(session && Object.assign(session, data));
    },
    updateMany: ({
      where,
      data,
    }: {
      where: { id?: string; familyId?: string };
      data: { revokedAt: Date };
    }) => {
      const matches = sessions.filter(
        (session) =>
          session.revokedAt === null &&
          (where.id === undefined || session.id === where.id) &&
          (where.familyId === undefined || session.familyId === where.familyId),
      );
      for (const session of matches) session.revokedAt = data.revokedAt;
      return Promise.resolve({ count: matches.length });
    },
  },
  // The only raw query on these paths is the row lock in refresh.
  $queryRaw: (_sql: TemplateStringsArray, hash: string) =>
    Promise.resolve(
      sessions
        .filter(({ tokenHash }) => tokenHash === hash)
        .map(({ id, userId, familyId, expiresAt, revokedAt }) => ({
          id,
          user_id: userId,
          family_id: familyId,
          expires_at: expiresAt,
          revoked_at: revokedAt,
        })),
    ),
  $transaction: (work: (tx: unknown) => Promise<unknown>) => work(prisma),
};

async function post(path: string, body: object): Promise<{ status: number; body: unknown }> {
  // A fresh app per request, so the login rate limiter does not interfere.
  return request(createUnitApp(prisma)).post(`/api/v1/auth/${path}`).send(body);
}

async function logIn(user: number): Promise<string> {
  const response = await post('login', { email: users[user]?.email, password: PASSWORD });
  expect(response.status).toBe(200);
  return (response.body as TokenBody).data.tokens.refreshToken;
}

const errorCode = (response: { body: unknown }): string =>
  (response.body as { error: { code: string } }).error.code;

describe('logout without a database', () => {
  beforeEach(() => {
    sessions = [];
    audit.mockClear();
  });

  it('stores only a hash of each refresh token', async () => {
    const token = await logIn(0);
    expect(sessions.map(({ tokenHash }) => tokenHash)).toEqual([sha256Hex(token)]);
    expect(JSON.stringify(sessions).includes(token)).toBe(false);
  });

  it('revokes only the session it was given', async () => {
    const [a, sameCustomer, b] = [await logIn(0), await logIn(0), await logIn(1)];

    const response = await post('logout', { refreshToken: a });
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ data: { loggedOut: true } });

    expect(
      sessions.filter(({ revokedAt }) => revokedAt !== null).map(({ tokenHash }) => tokenHash),
    ).toEqual([sha256Hex(a)]);
    for (const refreshToken of [sameCustomer, b]) {
      expect((await post('refresh', { refreshToken })).status).toBe(200);
    }
  });

  it('refuses a logged-out token and records the reuse', async () => {
    const refreshToken = await logIn(0);
    await post('logout', { refreshToken });

    const reuse = await post('refresh', { refreshToken });
    expect(reuse.status).toBe(401);
    expect(errorCode(reuse)).toBe('SESSION_REVOKED');
    const recorded = JSON.stringify(audit.mock.calls);
    expect(recorded).toContain('AUTH_LOGOUT');
    expect(recorded).toContain('AUTH_REFRESH_REUSE_DETECTED');
    expect(recorded.includes(refreshToken)).toBe(false);
  });

  it('still revokes the whole family when a rotated token is reused', async () => {
    const first = await logIn(0);
    const rotated = await post('refresh', { refreshToken: first });
    const second = (rotated.body as TokenBody).data.tokens.refreshToken;

    expect((await post('refresh', { refreshToken: first })).status).toBe(401);
    expect((await post('refresh', { refreshToken: second })).status).toBe(401);
    expect(sessions.every(({ revokedAt }) => revokedAt !== null)).toBe(true);
  });

  it.each([
    ['blank', { refreshToken: '' }],
    ['an unresolved Postman variable', { refreshToken: '{{refreshA}}' }],
    ['missing', {}],
  ])('answers 400 and revokes nothing when the token is %s', async (_label, body) => {
    await logIn(0);
    const response = await post('logout', body);
    expect(response.status).toBe(400);
    expect(errorCode(response)).toBe('VALIDATION_ERROR');
    expect(sessions.every(({ revokedAt }) => revokedAt === null)).toBe(true);
  });

  it('answers 200 for an unknown token, so 200 alone does not prove a logout', async () => {
    await logIn(0);
    expect((await post('logout', { refreshToken: 'x'.repeat(64) })).status).toBe(200);
    expect(sessions.every(({ revokedAt }) => revokedAt === null)).toBe(true);
  });
});

describe('Postman logout folder', () => {
  it('checks after each logout that the session was revoked', async () => {
    const collection = JSON.parse(
      await readFile(
        new URL('../../../docs/postman/FinCore.postman_collection.json', import.meta.url),
        'utf8',
      ),
    ) as { item: { name: string; item: { request: { url: { raw: string }; body: unknown } }[] }[] };
    const folder = collection.item.find(({ name }) => name.startsWith('7.'));
    expect(
      folder?.item.map(({ request: { url, body } }) => [
        url.raw.split('/').pop(),
        /\{\{(refresh[AB])\}\}/.exec(JSON.stringify(body))?.[1],
      ]),
    ).toEqual([
      ['logout', 'refreshA'],
      ['refresh', 'refreshA'],
      ['refresh', 'refreshB'],
      ['logout', 'refreshB'],
      ['refresh', 'refreshB'],
    ]);
  });
});
