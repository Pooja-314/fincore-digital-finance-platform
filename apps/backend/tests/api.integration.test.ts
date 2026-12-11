import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config/env.js';
import { createPrismaClient } from '../src/db/client.js';
import { postLedgerJournal } from '../src/db/ledger.js';
import { hashPassword, hashRequestPayload } from '../src/lib/crypto.js';
import { createRequireAuth } from '../src/middleware/auth.js';
import { correlationIdMiddleware } from '../src/middleware/correlation-id.js';
import { errorHandler } from '../src/middleware/error-handler.js';
import { withIdempotency } from '../src/middleware/idempotency.js';
import { assertTestDatabase, requireTestDatabaseUrl } from './helpers/test-database.js';

const testConfig = loadConfig({
  NODE_ENV: 'test',
  LOG_LEVEL: 'error',
  BACKEND_PORT: '4001',
  DATABASE_URL: requireTestDatabaseUrl(),
  JWT_ACCESS_SECRET: 'test_access_secret_at_least_32_characters_long_0001',
  JWT_REFRESH_SECRET: 'test_refresh_secret_at_least_32_characters_long_0002',
  JWT_ACCESS_TTL: '15m',
  JWT_REFRESH_TTL: '7d',
  CORS_ALLOWED_ORIGINS: 'http://localhost:3000',
  PAYMENT_WEBHOOK_SECRET: 'test_webhook_signing_secret_at_least_32_chars_0001',
});

const prisma = createPrismaClient();
const app = createApp({ prisma, config: testConfig });

interface AuthPayload {
  data: {
    user: { id: string; email: string; role: string; customerId: string | null };
    tokens: { accessToken: string; refreshToken: string; tokenType: string };
  };
}

async function resetAllTables(): Promise<void> {
  await assertTestDatabase(prisma);
  await prisma.$executeRawUnsafe(`
    TRUNCATE TABLE
      refresh_sessions,
      auth_users,
      ai_document_chunks,
      ai_documents,
      audit_events,
      settlement_records,
      account_holds,
      ledger_entries,
      ledger_journals,
      idempotency_keys,
      financial_accounts,
      customers,
      currencies
    RESTART IDENTITY CASCADE;
  `);
}

async function registerTestCustomer(
  email: string,
  fullName: string,
  password = 'StrongPassword!123',
): Promise<AuthPayload['data']> {
  const res = await request(app)
    .post('/api/v1/auth/register')
    .send({ email, password, fullName })
    .expect(201);
  return (res.body as AuthPayload).data;
}

async function createAdminAndLogin(): Promise<{ userId: string; accessToken: string }> {
  const password = 'AdminPassword!456';
  const passwordHash = await hashPassword(password);
  const admin = await prisma.authUser.create({
    data: {
      email: 'admin.synthetic@fincore.example',
      passwordHash,
      role: 'ADMIN',
      isActive: true,
    },
  });

  const loginRes = await request(app)
    .post('/api/v1/auth/login')
    .send({ email: admin.email, password })
    .expect(200);

  return {
    userId: admin.id,
    accessToken: (loginRes.body as AuthPayload).data.tokens.accessToken,
  };
}

describe('FinCore Milestone 2 — Authentication, Authorization/RBAC & Core REST APIs', () => {
  beforeAll(async () => {
    await prisma.$connect();
  });

  beforeEach(async () => {
    await resetAllTables();
  });

  afterAll(async () => {
    await resetAllTables();
    await prisma.$disconnect();
  });

  describe('0. Startup configuration & health endpoints', () => {
    it('fails fast when required JWT secrets are missing or identical', () => {
      expect(() =>
        loadConfig({
          DATABASE_URL: 'postgresql://user:pass@localhost:5432/db',
          JWT_ACCESS_SECRET: 'short',
          JWT_REFRESH_SECRET: 'short',
          PAYMENT_WEBHOOK_SECRET: 'test_webhook_signing_secret_at_least_32_chars_0001',
        }),
      ).toThrow(/Invalid backend configuration/);

      expect(() =>
        loadConfig({
          DATABASE_URL: 'postgresql://user:pass@localhost:5432/db',
          JWT_ACCESS_SECRET: 'identical_secret_value_at_least_32_characters_long',
          JWT_REFRESH_SECRET: 'identical_secret_value_at_least_32_characters_long',
          PAYMENT_WEBHOOK_SECRET: 'test_webhook_signing_secret_at_least_32_chars_0001',
        }),
      ).toThrow(/distinct/);
    });

    it('exposes /health and /ready verifying live PostgreSQL connectivity', async () => {
      const healthRes = await request(app).get('/health').expect(200);
      expect((healthRes.body as { status: string }).status).toBe('ok');

      const readyRes = await request(app).get('/ready').expect(200);
      expect((readyRes.body as { status: string }).status).toBe('ready');
    });
  });

  describe('1. Authentication, password hashing, JWT lifecycle & session revocation', () => {
    it('registers a customer, stores salted scrypt password hash & hashed refresh token, and allows login', async () => {
      const password = 'ValidPassword!123';
      const registered = await registerTestCustomer(
        'alice.m2@fincore.example',
        'Alice Synthetic',
        password,
      );

      expect(registered.user.role).toBe('CUSTOMER');
      expect(registered.user.customerId).toBeTruthy();
      expect(registered.tokens.tokenType).toBe('Bearer');
      expect('passwordHash' in registered.user).toBe(false);

      // Verify DB stores scrypt hash (never plaintext) and SHA-256 refresh token hash
      const dbUser = await prisma.authUser.findUniqueOrThrow({
        where: { id: registered.user.id },
      });
      expect(dbUser.passwordHash.startsWith('scrypt:')).toBe(true);
      expect(dbUser.passwordHash).not.toContain(password);

      const dbSession = await prisma.refreshSession.findFirstOrThrow({
        where: { userId: registered.user.id },
      });
      expect(dbSession.tokenHash).toHaveLength(64);
      expect(dbSession.tokenHash).not.toBe(registered.tokens.refreshToken);

      // Login with valid credentials succeeds
      const loginRes = await request(app)
        .post('/api/v1/auth/login')
        .send({ email: 'ALICE.M2@fincore.example', password })
        .expect(200);
      const loginBody = loginRes.body as AuthPayload;
      expect(loginBody.data.user.email).toBe('alice.m2@fincore.example');
      expect(loginBody.data.tokens.accessToken).toBeTruthy();

      // Current-user endpoint returns authenticated profile without sensitive fields
      const meRes = await request(app)
        .get('/api/v1/auth/me')
        .set('Authorization', `Bearer ${loginBody.data.tokens.accessToken}`)
        .expect(200);
      expect((meRes.body as { data: { user: { email: string } } }).data.user.email).toBe(
        'alice.m2@fincore.example',
      );
    });

    it('rejects duplicate registration and rejects self-assigned privileged roles', async () => {
      await registerTestCustomer('dup.m2@fincore.example', 'First User');

      await request(app)
        .post('/api/v1/auth/register')
        .send({
          email: 'dup.m2@fincore.example',
          password: 'StrongPassword!123',
          fullName: 'Duplicate User',
        })
        .expect(409);

      // Attempting to pass `role: ADMIN` must be rejected by strict schema validation
      await request(app)
        .post('/api/v1/auth/register')
        .send({
          email: 'escalate@fincore.example',
          password: 'StrongPassword!123',
          fullName: 'Role Escalation Attempt',
          role: 'ADMIN',
        })
        .expect(400);
    });

    it('rejects invalid credentials with safe generic error message', async () => {
      await registerTestCustomer('user.m2@fincore.example', 'Safe Error User');

      const wrongPass = await request(app)
        .post('/api/v1/auth/login')
        .send({ email: 'user.m2@fincore.example', password: 'WrongPassword!999' })
        .expect(401);

      const unknownEmail = await request(app)
        .post('/api/v1/auth/login')
        .send({ email: 'nobody@fincore.example', password: 'WrongPassword!999' })
        .expect(401);

      expect((wrongPass.body as { error: { message: string } }).error.message).toBe(
        (unknownEmail.body as { error: { message: string } }).error.message,
      );
    });

    it('rejects missing, malformed, wrong-secret, and expired JWT access tokens', async () => {
      const registered = await registerTestCustomer('jwt.m2@fincore.example', 'JWT Test User');

      await request(app).get('/api/v1/auth/me').expect(401);

      await request(app)
        .get('/api/v1/auth/me')
        .set('Authorization', 'Bearer not-a-valid-jwt')
        .expect(401);

      const wrongSecretToken = jwt.sign(
        {
          role: 'CUSTOMER',
          customerId: registered.user.customerId,
          type: 'access',
          jti: 'wrong-secret-jti',
        },
        'completely_different_signing_secret_at_least_32_chars',
        {
          algorithm: 'HS256',
          subject: registered.user.id,
          issuer: 'fincore-backend',
          audience: 'fincore-api',
          expiresIn: 60,
        },
      );
      await request(app)
        .get('/api/v1/auth/me')
        .set('Authorization', `Bearer ${wrongSecretToken}`)
        .expect(401);

      const expiredToken = jwt.sign(
        {
          role: 'CUSTOMER',
          customerId: registered.user.customerId,
          type: 'access',
          jti: 'expired-jti',
        },
        testConfig.JWT_ACCESS_SECRET,
        {
          algorithm: 'HS256',
          subject: registered.user.id,
          issuer: 'fincore-backend',
          audience: 'fincore-api',
          expiresIn: -10,
        },
      );
      const expiredRes = await request(app)
        .get('/api/v1/auth/me')
        .set('Authorization', `Bearer ${expiredToken}`)
        .expect(401);
      expect((expiredRes.body as { error: { code: string } }).error.code).toBe('TOKEN_EXPIRED');
    });

    it('rotates refresh tokens, detects revoked-token reuse, and revokes sessions on logout', async () => {
      const registered = await registerTestCustomer('refresh.m2@fincore.example', 'Refresh User');
      const firstRefresh = registered.tokens.refreshToken;

      const refreshRes = await request(app)
        .post('/api/v1/auth/refresh')
        .send({ refreshToken: firstRefresh })
        .expect(200);
      const secondRefresh = (refreshRes.body as { data: { tokens: { refreshToken: string } } }).data
        .tokens.refreshToken;
      expect(secondRefresh).not.toBe(firstRefresh);

      // Reusing the already-rotated first refresh token must fail AND revoke the replacement session family
      await request(app)
        .post('/api/v1/auth/refresh')
        .send({ refreshToken: firstRefresh })
        .expect(401);

      await request(app)
        .post('/api/v1/auth/refresh')
        .send({ refreshToken: secondRefresh })
        .expect(401);

      // Fresh login + explicit logout must revoke the session
      const loginRes = await request(app)
        .post('/api/v1/auth/login')
        .send({ email: 'refresh.m2@fincore.example', password: 'StrongPassword!123' })
        .expect(200);
      const activeRefresh = (loginRes.body as AuthPayload).data.tokens.refreshToken;

      await request(app)
        .post('/api/v1/auth/logout')
        .send({ refreshToken: activeRefresh })
        .expect(200);

      await request(app)
        .post('/api/v1/auth/refresh')
        .send({ refreshToken: activeRefresh })
        .expect(401);
    });

    it('logout revokes only the session it was given', async () => {
      const email = 'logout.scope@fincore.example';
      const first = (await registerTestCustomer(email, 'Logout Scope')).tokens.refreshToken;
      const other = await registerTestCustomer('logout.other@fincore.example', 'Logout Other');
      // A separate app instance has its own login limiter. This file's shared app already
      // uses all five logins allowed per window, and the RBAC tests need the last one.
      const loginRes = await request(createApp({ prisma, config: testConfig }))
        .post('/api/v1/auth/login')
        .send({ email, password: 'StrongPassword!123' })
        .expect(200);
      const second = (loginRes.body as AuthPayload).data.tokens.refreshToken;

      await request(app).post('/api/v1/auth/logout').send({ refreshToken: first }).expect(200);

      const refused = await request(app)
        .post('/api/v1/auth/refresh')
        .send({ refreshToken: first })
        .expect(401);
      expect((refused.body as { error: { code: string } }).error.code).toBe('SESSION_REVOKED');
      // Neither the same customer's other login nor another customer is logged out.
      for (const refreshToken of [second, other.tokens.refreshToken]) {
        await request(app).post('/api/v1/auth/refresh').send({ refreshToken }).expect(200);
      }
    });
  });

  describe('2. RBAC, customer isolation (IDOR prevention) & core read APIs', () => {
    it('enforces customer ownership on accounts, ledger entries, and transactions, and enforces ADMIN RBAC', async () => {
      const alice = await registerTestCustomer('alice.rbac@fincore.example', 'Alice RBAC');
      const bob = await registerTestCustomer('bob.rbac@fincore.example', 'Bob RBAC');
      const admin = await createAdminAndLogin();

      await prisma.currency.create({ data: { code: 'USD', name: 'US Dollar', minorUnits: 2 } });

      const treasury = await prisma.financialAccount.create({
        data: {
          accountNumber: 'SYS-TREAS-M2',
          accountType: 'SYSTEM_TREASURY',
          normalBalance: 'DEBIT',
          currencyCode: 'USD',
          allowNegativeBalance: true,
        },
      });
      const aliceAccount = await prisma.financialAccount.create({
        data: {
          accountNumber: 'WAL-ALICE-M2',
          customerId: alice.user.customerId,
          accountType: 'CUSTOMER_WALLET',
          normalBalance: 'CREDIT',
          currencyCode: 'USD',
        },
      });
      const bobAccount = await prisma.financialAccount.create({
        data: {
          accountNumber: 'WAL-BOB-M2',
          customerId: bob.user.customerId,
          accountType: 'CUSTOMER_WALLET',
          normalBalance: 'CREDIT',
          currencyCode: 'USD',
        },
      });

      await postLedgerJournal(prisma, {
        referenceId: 'JRN-ALICE-001',
        journalType: 'DEPOSIT',
        description: 'Alice deposit',
        correlationId: 'corr-alice-1',
        entries: [
          { accountId: treasury.id, direction: 'DEBIT', amountMinor: 5000n, currencyCode: 'USD' },
          {
            accountId: aliceAccount.id,
            direction: 'CREDIT',
            amountMinor: 5000n,
            currencyCode: 'USD',
          },
        ],
      });

      await postLedgerJournal(prisma, {
        referenceId: 'JRN-BOB-001',
        journalType: 'DEPOSIT',
        description: 'Bob deposit',
        correlationId: 'corr-bob-1',
        entries: [
          { accountId: treasury.id, direction: 'DEBIT', amountMinor: 8000n, currencyCode: 'USD' },
          {
            accountId: bobAccount.id,
            direction: 'CREDIT',
            amountMinor: 8000n,
            currencyCode: 'USD',
          },
        ],
      });

      // Alice sees ONLY her own account
      const aliceList = await request(app)
        .get('/api/v1/accounts')
        .set('Authorization', `Bearer ${alice.tokens.accessToken}`)
        .expect(200);
      const aliceItems = (aliceList.body as { data: { items: { id: string }[] } }).data.items;
      expect(aliceItems).toHaveLength(1);
      expect(aliceItems[0]?.id).toBe(aliceAccount.id);

      // Alice can view her own account details + exact minor-unit balance
      const aliceDetail = await request(app)
        .get(`/api/v1/accounts/${aliceAccount.id}`)
        .set('Authorization', `Bearer ${alice.tokens.accessToken}`)
        .expect(200);
      expect(
        (aliceDetail.body as { data: { balances: { ledgerBalanceMinor: string } } }).data.balances
          .ledgerBalanceMinor,
      ).toBe('5000');

      // Cross-customer IDOR prevention: Alice CANNOT access Bob's account, ledger entries, or transactions
      await request(app)
        .get(`/api/v1/accounts/${bobAccount.id}`)
        .set('Authorization', `Bearer ${alice.tokens.accessToken}`)
        .expect(403);

      await request(app)
        .get(`/api/v1/accounts/${bobAccount.id}/ledger-entries`)
        .set('Authorization', `Bearer ${alice.tokens.accessToken}`)
        .expect(403);

      await request(app)
        .get(`/api/v1/transactions?accountId=${bobAccount.id}`)
        .set('Authorization', `Bearer ${alice.tokens.accessToken}`)
        .expect(403);

      // Alice's ledger-entries & transactions return ONLY her entries/journals
      const aliceEntries = await request(app)
        .get(`/api/v1/accounts/${aliceAccount.id}/ledger-entries`)
        .set('Authorization', `Bearer ${alice.tokens.accessToken}`)
        .expect(200);
      expect(
        (aliceEntries.body as { data: { items: { amountMinor: string }[] } }).data.items,
      ).toHaveLength(1);

      const aliceTx = await request(app)
        .get('/api/v1/transactions')
        .set('Authorization', `Bearer ${alice.tokens.accessToken}`)
        .expect(200);
      const aliceJournals = (aliceTx.body as { data: { items: { referenceId: string }[] } }).data
        .items;
      expect(aliceJournals).toHaveLength(1);
      expect(aliceJournals[0]?.referenceId).toBe('JRN-ALICE-001');

      // Customer CANNOT access ADMIN route (403); ADMIN CAN access ADMIN route & both accounts (200)
      await request(app)
        .get('/api/v1/admin/customers')
        .set('Authorization', `Bearer ${alice.tokens.accessToken}`)
        .expect(403);

      const adminCustomers = await request(app)
        .get('/api/v1/admin/customers?page=1&limit=1')
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .expect(200);
      expect(
        (adminCustomers.body as { pagination: { total: number; totalPages: number } }).pagination
          .total,
      ).toBe(2);
      expect(
        (adminCustomers.body as { pagination: { totalPages: number } }).pagination.totalPages,
      ).toBe(2);

      await request(app)
        .get(`/api/v1/accounts/${bobAccount.id}`)
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .expect(200);
    });
  });

  describe('3. Input validation, error handling & reusable PostgreSQL idempotency', () => {
    it('validates malformed JSON, weak passwords, invalid UUIDs, and unknown routes safely', async () => {
      const alice = await registerTestCustomer('val.m2@fincore.example', 'Validation User');

      await request(app)
        .post('/api/v1/auth/register')
        .set('Content-Type', 'application/json')
        .send('{malformed-json')
        .expect(400);

      await request(app)
        .post('/api/v1/auth/register')
        .send({ email: 'weak@fincore.example', password: 'weak', fullName: 'Weak Pass' })
        .expect(400);

      await request(app)
        .get('/api/v1/accounts/not-a-uuid')
        .set('Authorization', `Bearer ${alice.tokens.accessToken}`)
        .expect(400);

      await request(app).get('/api/v1/does-not-exist').expect(404);
    });

    it('replays identical idempotent PATCH /api/v1/customers/me and rejects conflicting payloads with 409', async () => {
      const alice = await registerTestCustomer('idem.m2@fincore.example', 'Original Name');
      const idemKey = 'idem-profile-update-0001';

      const first = await request(app)
        .patch('/api/v1/customers/me')
        .set('Authorization', `Bearer ${alice.tokens.accessToken}`)
        .set('Idempotency-Key', idemKey)
        .send({ fullName: 'Updated Name' })
        .expect(200);
      expect(
        (first.body as { data: { customer: { fullName: string } } }).data.customer.fullName,
      ).toBe('Updated Name');

      // Replaying with the same key and identical payload returns cached response with replay header
      const replay = await request(app)
        .patch('/api/v1/customers/me')
        .set('Authorization', `Bearer ${alice.tokens.accessToken}`)
        .set('Idempotency-Key', idemKey)
        .send({ fullName: 'Updated Name' })
        .expect(200);
      expect(replay.headers['x-idempotency-replayed']).toBe('true');
      expect(
        (replay.body as { data: { customer: { fullName: string } } }).data.customer.fullName,
      ).toBe('Updated Name');

      // Replaying the same key with a DIFFERENT payload returns 409 IDEMPOTENCY_CONFLICT
      const conflict = await request(app)
        .patch('/api/v1/customers/me')
        .set('Authorization', `Bearer ${alice.tokens.accessToken}`)
        .set('Idempotency-Key', idemKey)
        .send({ fullName: 'Conflicting Name' })
        .expect(409);
      expect((conflict.body as { error: { code: string } }).error.code).toBe(
        'IDEMPOTENCY_CONFLICT',
      );
    });

    it('never persists accessToken or refreshToken in idempotency_keys on registration and isolates independent callers', async () => {
      const sharedKey = 'shared-anon-idem-key-0001';

      const regA = await request(app)
        .post('/api/v1/auth/register')
        .set('Idempotency-Key', sharedKey)
        .send({
          email: 'caller.a@fincore.example',
          password: 'StrongPassword!123',
          fullName: 'Caller A',
        })
        .expect(201);
      const bodyA = regA.body as AuthPayload;

      // Zero idempotency records (and zero plaintext tokens) may be persisted for registration
      expect(await prisma.idempotencyKey.count()).toBe(0);

      // An independent caller sending the exact same Idempotency-Key registers as themselves
      // and NEVER receives Caller A's authentication tokens
      const regB = await request(app)
        .post('/api/v1/auth/register')
        .set('Idempotency-Key', sharedKey)
        .send({
          email: 'caller.b@fincore.example',
          password: 'StrongPassword!456',
          fullName: 'Caller B',
        })
        .expect(201);
      const bodyB = regB.body as AuthPayload;

      expect(bodyB.data.user.email).toBe('caller.b@fincore.example');
      expect(bodyB.data.tokens.accessToken).not.toBe(bodyA.data.tokens.accessToken);
      expect(bodyB.data.tokens.refreshToken).not.toBe(bodyA.data.tokens.refreshToken);
      expect(await prisma.idempotencyKey.count()).toBe(0);
    });

    it('prevents concurrent refresh-token double rotation and durably revokes the session family on reuse', async () => {
      const alice = await registerTestCustomer('race.refresh@fincore.example', 'Race Refresh User');
      const originalRefresh = alice.tokens.refreshToken;

      const [res1, res2] = await Promise.all([
        request(app).post('/api/v1/auth/refresh').send({ refreshToken: originalRefresh }),
        request(app).post('/api/v1/auth/refresh').send({ refreshToken: originalRefresh }),
      ]);

      const statuses = [res1.status, res2.status].sort((a, b) => a - b);
      expect(statuses).toEqual([200, 401]);

      const winner = res1.status === 200 ? res1 : res2;
      const loser = res1.status === 401 ? res1 : res2;
      expect((loser.body as { error: { code: string } }).error.code).toBe('SESSION_REVOKED');

      // Only 2 sessions total in family (original + 1 replacement; no orphaned second replacement)
      const allSessions = await prisma.refreshSession.findMany({
        where: { userId: alice.user.id },
      });
      expect(allSessions).toHaveLength(2);

      // Reuse detection from the concurrent loser must have durably revoked ALL sessions in the family
      const activeSessions = allSessions.filter((s) => s.revokedAt === null);
      expect(activeSessions).toHaveLength(0);

      // Winner's replacement token must also be rejected because the family was revoked
      const winnerReplacement = (winner.body as { data: { tokens: { refreshToken: string } } }).data
        .tokens.refreshToken;
      await request(app)
        .post('/api/v1/auth/refresh')
        .send({ refreshToken: winnerReplacement })
        .expect(401);
    });

    it('blocks concurrent duplicate requests while IN_PROGRESS, recovers expired IN_PROGRESS, and retries FAILED records', async () => {
      const alice = await registerTestCustomer('idem.recover@fincore.example', 'Recover User');
      const scope = `user:${alice.user.id}:PATCH:/api/v1/customers/me`.slice(0, 120);
      const payload = { fullName: 'Recovered Name' };
      const reqHash = hashRequestPayload(payload);

      // 1. Active IN_PROGRESS record (lockedUntil in future) blocks concurrent duplicate with 409
      const activeKey = 'idem-active-lock-0001';
      await prisma.idempotencyKey.create({
        data: {
          scope,
          key: activeKey,
          requestHash: reqHash,
          status: 'IN_PROGRESS',
          lockedUntil: new Date(Date.now() + 60_000),
          expiresAt: new Date(Date.now() + 3600_000),
        },
      });

      const inProgressRes = await request(app)
        .patch('/api/v1/customers/me')
        .set('Authorization', `Bearer ${alice.tokens.accessToken}`)
        .set('Idempotency-Key', activeKey)
        .send(payload)
        .expect(409);
      expect((inProgressRes.body as { error: { code: string } }).error.code).toBe(
        'IDEMPOTENCY_IN_PROGRESS',
      );

      // 2. Expired IN_PROGRESS record (lockedUntil in past) is safely recovered and completed
      const expiredKey = 'idem-expired-lock-0001';
      await prisma.idempotencyKey.create({
        data: {
          scope,
          key: expiredKey,
          requestHash: reqHash,
          status: 'IN_PROGRESS',
          lockedUntil: new Date(Date.now() - 5_000),
          expiresAt: new Date(Date.now() + 3600_000),
        },
      });

      const recoveredRes = await request(app)
        .patch('/api/v1/customers/me')
        .set('Authorization', `Bearer ${alice.tokens.accessToken}`)
        .set('Idempotency-Key', expiredKey)
        .send(payload)
        .expect(200);
      expect(
        (recoveredRes.body as { data: { customer: { fullName: string } } }).data.customer.fullName,
      ).toBe('Recovered Name');

      const expiredRecordAfter = await prisma.idempotencyKey.findUniqueOrThrow({
        where: { scope_key: { scope, key: expiredKey } },
      });
      expect(expiredRecordAfter.status).toBe('COMPLETED');

      // 3. FAILED record can be safely retried and transitions to COMPLETED
      const failedKey = 'idem-failed-retry-0001';
      const failedPayload = { fullName: 'Retried After Failure' };
      await prisma.idempotencyKey.create({
        data: {
          scope,
          key: failedKey,
          requestHash: hashRequestPayload(failedPayload),
          status: 'FAILED',
          lockedUntil: null,
          expiresAt: new Date(Date.now() + 3600_000),
        },
      });

      const retriedRes = await request(app)
        .patch('/api/v1/customers/me')
        .set('Authorization', `Bearer ${alice.tokens.accessToken}`)
        .set('Idempotency-Key', failedKey)
        .send(failedPayload)
        .expect(200);
      expect(
        (retriedRes.body as { data: { customer: { fullName: string } } }).data.customer.fullName,
      ).toBe('Retried After Failure');

      const failedRecordAfter = await prisma.idempotencyKey.findUniqueOrThrow({
        where: { scope_key: { scope, key: failedKey } },
      });
      expect(failedRecordAfter.status).toBe('COMPLETED');
    });

    it('surfaces 500 and marks record FAILED when idempotency completion persistence fails', async () => {
      const alice = await registerTestCustomer('idem.fail@fincore.example', 'Persist Fail User');
      const testApp = express();
      testApp.use(express.json());
      testApp.use(correlationIdMiddleware);
      const requireAuth = createRequireAuth(prisma, testConfig);
      testApp.post(
        '/test-persist-fail',
        requireAuth,
        withIdempotency(prisma, () => Promise.resolve({ statusCode: 200, body: { ok: true } }), {
          persistCompletion: () => Promise.reject(new Error('Simulated DB persistence outage')),
        }),
      );
      testApp.use(errorHandler);

      const failKey = 'idem-persist-fail-0001';
      const res = await request(testApp)
        .post('/test-persist-fail')
        .set('Authorization', `Bearer ${alice.tokens.accessToken}`)
        .set('Idempotency-Key', failKey)
        .send({ action: 'ping' })
        .expect(500);

      expect((res.body as { error: { code: string } }).error.code).toBe(
        'IDEMPOTENCY_PERSISTENCE_FAILED',
      );

      const scope = `user:${alice.user.id}:POST:/test-persist-fail`.slice(0, 120);
      const persisted = await prisma.idempotencyKey.findUniqueOrThrow({
        where: { scope_key: { scope, key: failKey } },
      });
      expect(persisted.status).toBe('FAILED');
      expect(persisted.responseBody).toBeNull();
    });
  });
});
