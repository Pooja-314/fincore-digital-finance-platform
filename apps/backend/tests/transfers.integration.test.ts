import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config/env.js';
import { createPrismaClient } from '../src/db/client.js';
import { getAccountBalances, postLedgerJournal } from '../src/db/ledger.js';
import { hashPassword } from '../src/lib/crypto.js';
import { executeTransfer, type TransferResponseBody } from '../src/services/transfer.service.js';
import { assertTestDatabase, requireTestDatabaseUrl } from './helpers/test-database.js';

const testConfig = loadConfig({
  NODE_ENV: 'test',
  LOG_LEVEL: 'error',
  BACKEND_PORT: '4002',
  DATABASE_URL: requireTestDatabaseUrl(),
  JWT_ACCESS_SECRET: 'test_access_secret_at_least_32_characters_long_0001',
  JWT_REFRESH_SECRET: 'test_refresh_secret_at_least_32_characters_long_0002',
  JWT_ACCESS_TTL: '15m',
  JWT_REFRESH_TTL: '7d',
  CORS_ALLOWED_ORIGINS: 'http://localhost:3000',
  PAYMENT_WEBHOOK_SECRET: 'test_webhook_signing_secret_at_least_32_chars_0001',
});

const prisma = createPrismaClient();
let app = createApp({ prisma, config: testConfig });

interface AuthPayload {
  data: {
    user: { id: string; email: string; role: 'CUSTOMER' | 'ADMIN'; customerId: string | null };
    tokens: { accessToken: string; refreshToken: string };
  };
}

async function resetAllTables(): Promise<void> {
  await assertTestDatabase(prisma);
  await prisma.$executeRawUnsafe(`
    TRUNCATE TABLE
      transfers,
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

async function setupTransferFixtures() {
  await prisma.currency.createMany({
    data: [
      { code: 'USD', name: 'US Dollar', minorUnits: 2 },
      { code: 'JPY', name: 'Japanese Yen', minorUnits: 0 },
    ],
  });

  const aliceReg = await request(app)
    .post('/api/v1/auth/register')
    .send({
      email: 'alice.trf@fincore.example',
      password: 'StrongPassword!123',
      fullName: 'Alice Transfer',
    })
    .expect(201);
  const alice = (aliceReg.body as AuthPayload).data;

  const bobReg = await request(app)
    .post('/api/v1/auth/register')
    .send({
      email: 'bob.trf@fincore.example',
      password: 'StrongPassword!123',
      fullName: 'Bob Transfer',
    })
    .expect(201);
  const bob = (bobReg.body as AuthPayload).data;

  const adminPassword = 'AdminPassword!789';
  const adminUser = await prisma.authUser.create({
    data: {
      email: 'admin.trf@fincore.example',
      passwordHash: await hashPassword(adminPassword),
      role: 'ADMIN',
      isActive: true,
    },
  });
  const adminLogin = await request(app)
    .post('/api/v1/auth/login')
    .send({ email: adminUser.email, password: adminPassword })
    .expect(200);
  const adminToken = (adminLogin.body as AuthPayload).data.tokens.accessToken;

  const treasury = await prisma.financialAccount.create({
    data: {
      accountNumber: 'SYS-TREAS-TRF',
      accountType: 'SYSTEM_TREASURY',
      normalBalance: 'DEBIT',
      currencyCode: 'USD',
      allowNegativeBalance: true,
    },
  });

  const aliceUsd = await prisma.financialAccount.create({
    data: {
      accountNumber: 'WAL-ALICE-USD',
      customerId: alice.user.customerId,
      accountType: 'CUSTOMER_WALLET',
      normalBalance: 'CREDIT',
      currencyCode: 'USD',
    },
  });

  const bobUsd = await prisma.financialAccount.create({
    data: {
      accountNumber: 'WAL-BOB-USD',
      customerId: bob.user.customerId,
      accountType: 'CUSTOMER_WALLET',
      normalBalance: 'CREDIT',
      currencyCode: 'USD',
    },
  });

  const bobJpy = await prisma.financialAccount.create({
    data: {
      accountNumber: 'WAL-BOB-JPY',
      customerId: bob.user.customerId,
      accountType: 'CUSTOMER_WALLET',
      normalBalance: 'CREDIT',
      currencyCode: 'JPY',
    },
  });

  const closedUsd = await prisma.financialAccount.create({
    data: {
      accountNumber: 'WAL-CLOSED-USD',
      customerId: bob.user.customerId,
      accountType: 'CUSTOMER_WALLET',
      normalBalance: 'CREDIT',
      currencyCode: 'USD',
      status: 'CLOSED',
    },
  });

  // Fund Alice with $100.00 (10000 minor units)
  await postLedgerJournal(prisma, {
    referenceId: 'JRN-FUND-ALICE-100',
    journalType: 'DEPOSIT',
    description: 'Initial synthetic funding $100.00',
    correlationId: 'corr-fund-alice',
    entries: [
      { accountId: treasury.id, direction: 'DEBIT', amountMinor: 10000n, currencyCode: 'USD' },
      { accountId: aliceUsd.id, direction: 'CREDIT', amountMinor: 10000n, currencyCode: 'USD' },
    ],
  });

  return {
    alice,
    bob,
    adminToken,
    treasuryId: treasury.id,
    aliceUsdId: aliceUsd.id,
    bobUsdId: bobUsd.id,
    bobJpyId: bobJpy.id,
    closedUsdId: closedUsd.id,
  };
}

describe('FinCore Milestone 3 — Transfer Consistency Engine (Assessment 07)', () => {
  beforeAll(async () => {
    await prisma.$connect();
  });

  beforeEach(async () => {
    await resetAllTables();
    // Each test gets a fresh process-local login rate-limit window.
    app = createApp({ prisma, config: testConfig });
  });

  afterAll(async () => {
    await resetAllTables();
    await prisma.$disconnect();
  });

  it('executes a valid transfer atomically with balanced debit/credit entries and exact balances', async () => {
    const { alice, aliceUsdId, bobUsdId } = await setupTransferFixtures();

    const res = await request(app)
      .post('/api/v1/transfers')
      .set('Authorization', `Bearer ${alice.tokens.accessToken}`)
      .set('Idempotency-Key', 'trf-valid-0001')
      .send({
        sourceAccountId: aliceUsdId,
        destinationAccountId: bobUsdId,
        amountMinor: '2500',
        currencyCode: 'USD',
        description: 'Synthetic P2P transfer $25.00',
      })
      .expect(201);

    const body = res.body as TransferResponseBody;
    expect(body.data.transfer.status).toBe('COMPLETED');
    expect(body.data.transfer.amountMinor).toBe('2500');

    const aliceBal = await getAccountBalances(prisma, aliceUsdId);
    const bobBal = await getAccountBalances(prisma, bobUsdId);
    expect(aliceBal.ledgerBalanceMinor).toBe(7500n);
    expect(bobBal.ledgerBalanceMinor).toBe(2500n);

    const entries = await prisma.ledgerEntry.findMany({
      where: { journalId: body.data.transfer.journalId },
      orderBy: { lineNumber: 'asc' },
    });
    expect(entries).toHaveLength(2);
    expect(entries[0]?.direction).toBe('DEBIT');
    expect(entries[0]?.accountId).toBe(aliceUsdId);
    expect(entries[1]?.direction).toBe('CREDIT');
    expect(entries[1]?.accountId).toBe(bobUsdId);
  });

  it('rejects insufficient funds (including when active holds reduce available balance)', async () => {
    const { alice, aliceUsdId, bobUsdId } = await setupTransferFixtures();

    // Place an active $70.00 hold on Alice's $100.00 wallet -> $30.00 available
    await prisma.accountHold.create({
      data: {
        accountId: aliceUsdId,
        referenceId: 'HOLD-ALICE-70',
        amountMinor: 7000n,
        currencyCode: 'USD',
        status: 'ACTIVE',
        reason: 'Pending authorization',
      },
    });

    const res = await request(app)
      .post('/api/v1/transfers')
      .set('Authorization', `Bearer ${alice.tokens.accessToken}`)
      .set('Idempotency-Key', 'trf-insuff-0001')
      .send({
        sourceAccountId: aliceUsdId,
        destinationAccountId: bobUsdId,
        amountMinor: '4000',
        currencyCode: 'USD',
      })
      .expect(422);

    expect((res.body as { error: { code: string } }).error.code).toBe('INSUFFICIENT_FUNDS');
    expect(await prisma.transfer.count()).toBe(0);
    expect(await prisma.idempotencyKey.count()).toBe(0);
  });

  it('rejects invalid amounts, same-account, cross-currency, unauthorized source, and closed accounts', async () => {
    const { alice, bob, aliceUsdId, bobUsdId, bobJpyId, closedUsdId } =
      await setupTransferFixtures();

    // Missing Idempotency-Key
    await request(app)
      .post('/api/v1/transfers')
      .set('Authorization', `Bearer ${alice.tokens.accessToken}`)
      .send({
        sourceAccountId: aliceUsdId,
        destinationAccountId: bobUsdId,
        amountMinor: '100',
        currencyCode: 'USD',
      })
      .expect(400);

    // Invalid amount (zero & decimal string)
    await request(app)
      .post('/api/v1/transfers')
      .set('Authorization', `Bearer ${alice.tokens.accessToken}`)
      .set('Idempotency-Key', 'trf-bad-amt-1')
      .send({
        sourceAccountId: aliceUsdId,
        destinationAccountId: bobUsdId,
        amountMinor: '0',
        currencyCode: 'USD',
      })
      .expect(400);

    await request(app)
      .post('/api/v1/transfers')
      .set('Authorization', `Bearer ${alice.tokens.accessToken}`)
      .set('Idempotency-Key', 'trf-bad-amt-2')
      .send({
        sourceAccountId: aliceUsdId,
        destinationAccountId: bobUsdId,
        amountMinor: '10.50',
        currencyCode: 'USD',
      })
      .expect(400);

    // Same source and destination
    await request(app)
      .post('/api/v1/transfers')
      .set('Authorization', `Bearer ${alice.tokens.accessToken}`)
      .set('Idempotency-Key', 'trf-same-acct-1')
      .send({
        sourceAccountId: aliceUsdId,
        destinationAccountId: aliceUsdId,
        amountMinor: '100',
        currencyCode: 'USD',
      })
      .expect(400);

    // Cross-currency
    const crossCurr = await request(app)
      .post('/api/v1/transfers')
      .set('Authorization', `Bearer ${alice.tokens.accessToken}`)
      .set('Idempotency-Key', 'trf-cross-curr-1')
      .send({
        sourceAccountId: aliceUsdId,
        destinationAccountId: bobJpyId,
        amountMinor: '100',
        currencyCode: 'USD',
      })
      .expect(422);
    expect((crossCurr.body as { error: { code: string } }).error.code).toBe('CURRENCY_MISMATCH');

    // Unauthorized source account (Bob tries to debit Alice's wallet)
    await request(app)
      .post('/api/v1/transfers')
      .set('Authorization', `Bearer ${bob.tokens.accessToken}`)
      .set('Idempotency-Key', 'trf-unauth-src-1')
      .send({
        sourceAccountId: aliceUsdId,
        destinationAccountId: bobUsdId,
        amountMinor: '100',
        currencyCode: 'USD',
      })
      .expect(403);

    // Closed destination account
    const closedRes = await request(app)
      .post('/api/v1/transfers')
      .set('Authorization', `Bearer ${alice.tokens.accessToken}`)
      .set('Idempotency-Key', 'trf-closed-dst-1')
      .send({
        sourceAccountId: aliceUsdId,
        destinationAccountId: closedUsdId,
        amountMinor: '100',
        currencyCode: 'USD',
      })
      .expect(422);
    expect((closedRes.body as { error: { code: string } }).error.code).toBe('ACCOUNT_NOT_ACTIVE');
    expect(await prisma.transfer.count()).toBe(0);
  });

  it('replays duplicate idempotent transfer safely and rejects conflicting payload with 409', async () => {
    const { alice, aliceUsdId, bobUsdId } = await setupTransferFixtures();
    const key = 'trf-idem-replay-0001';

    const first = await request(app)
      .post('/api/v1/transfers')
      .set('Authorization', `Bearer ${alice.tokens.accessToken}`)
      .set('Idempotency-Key', key)
      .send({
        sourceAccountId: aliceUsdId,
        destinationAccountId: bobUsdId,
        amountMinor: '1500',
        currencyCode: 'USD',
        description: 'Idempotent transfer',
      })
      .expect(201);

    const replay = await request(app)
      .post('/api/v1/transfers')
      .set('Authorization', `Bearer ${alice.tokens.accessToken}`)
      .set('Idempotency-Key', key)
      .send({
        sourceAccountId: aliceUsdId,
        destinationAccountId: bobUsdId,
        amountMinor: '1500',
        currencyCode: 'USD',
        description: 'Idempotent transfer',
      })
      .expect(201);

    expect(replay.headers['x-idempotency-replayed']).toBe('true');
    expect((replay.body as TransferResponseBody).data.transfer.id).toBe(
      (first.body as TransferResponseBody).data.transfer.id,
    );

    // Conflicting payload with same Idempotency-Key -> 409 IDEMPOTENCY_CONFLICT
    const conflict = await request(app)
      .post('/api/v1/transfers')
      .set('Authorization', `Bearer ${alice.tokens.accessToken}`)
      .set('Idempotency-Key', key)
      .send({
        sourceAccountId: aliceUsdId,
        destinationAccountId: bobUsdId,
        amountMinor: '2000',
        currencyCode: 'USD',
        description: 'Idempotent transfer',
      })
      .expect(409);

    expect((conflict.body as { error: { code: string } }).error.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(await prisma.transfer.count()).toBe(1);
    expect((await getAccountBalances(prisma, aliceUsdId)).ledgerBalanceMinor).toBe(8500n);
  });

  it('prevents duplicate transfers under 5 concurrent requests sharing the same Idempotency-Key', async () => {
    const { alice, aliceUsdId, bobUsdId } = await setupTransferFixtures();
    const key = 'trf-concurrent-idem-0001';

    const responses = await Promise.all(
      Array.from({ length: 5 }, () =>
        request(app)
          .post('/api/v1/transfers')
          .set('Authorization', `Bearer ${alice.tokens.accessToken}`)
          .set('Idempotency-Key', key)
          .send({
            sourceAccountId: aliceUsdId,
            destinationAccountId: bobUsdId,
            amountMinor: '2000',
            currencyCode: 'USD',
            description: 'Concurrent duplicate test',
          }),
      ),
    );

    for (const res of responses) {
      expect(res.status).toBe(201);
    }

    const ids = new Set(responses.map((r) => (r.body as TransferResponseBody).data.transfer.id));
    expect(ids.size).toBe(1);
    expect(await prisma.transfer.count()).toBe(1);
    expect((await getAccountBalances(prisma, aliceUsdId)).ledgerBalanceMinor).toBe(8000n);
    expect((await getAccountBalances(prisma, bobUsdId)).ledgerBalanceMinor).toBe(2000n);
  });

  it('prevents overdraft under 5 concurrent $60 transfers competing for a $100 balance', async () => {
    const { alice, aliceUsdId, bobUsdId } = await setupTransferFixtures();

    const responses = await Promise.all(
      Array.from({ length: 5 }, (_, idx) =>
        request(app)
          .post('/api/v1/transfers')
          .set('Authorization', `Bearer ${alice.tokens.accessToken}`)
          .set('Idempotency-Key', `trf-race-bal-000${String(idx + 1)}`)
          .send({
            sourceAccountId: aliceUsdId,
            destinationAccountId: bobUsdId,
            amountMinor: '6000',
            currencyCode: 'USD',
            description: `Competing transfer ${String(idx + 1)}`,
          }),
      ),
    );

    const succeeded = responses.filter((r) => r.status === 201);
    const failedInsufficient = responses.filter(
      (r) =>
        r.status === 422 &&
        (r.body as { error: { code: string } }).error.code === 'INSUFFICIENT_FUNDS',
    );

    expect(succeeded).toHaveLength(1);
    expect(failedInsufficient).toHaveLength(4);
    expect(await prisma.transfer.count()).toBe(1);
    expect((await getAccountBalances(prisma, aliceUsdId)).ledgerBalanceMinor).toBe(4000n);
    expect((await getAccountBalances(prisma, bobUsdId)).ledgerBalanceMinor).toBe(6000n);
  });

  it('rolls back journal, entries, transfer, and idempotency key atomically on mid-transaction failure', async () => {
    const { alice, aliceUsdId, bobUsdId } = await setupTransferFixtures();

    await expect(
      executeTransfer(prisma, {
        auth: {
          userId: alice.user.id,
          email: alice.user.email,
          role: alice.user.role,
          customerId: alice.user.customerId,
        },
        idempotencyKey: 'trf-rollback-fail-0001',
        sourceAccountId: aliceUsdId,
        destinationAccountId: bobUsdId,
        amountMinor: 3000n,
        currencyCode: 'USD',
        description: 'Injected failure after journal posted',
        correlationId: 'corr-rollback-trf',
        afterJournalPostedHook: () => Promise.reject(new Error('Simulated failure after posting')),
      }),
    ).rejects.toThrow(/Simulated failure after posting/);

    expect(await prisma.transfer.count()).toBe(0);
    expect(await prisma.idempotencyKey.count()).toBe(0);
    // Only the initial funding journal remains
    expect(await prisma.ledgerJournal.count()).toBe(1);
    expect((await getAccountBalances(prisma, aliceUsdId)).ledgerBalanceMinor).toBe(10000n);
    expect((await getAccountBalances(prisma, bobUsdId)).ledgerBalanceMinor).toBe(0n);
  });

  it('supports ADMIN-only atomic transfer reversal preserving original entries and rejecting double reversal', async () => {
    const { alice, adminToken, aliceUsdId, bobUsdId } = await setupTransferFixtures();

    const created = await request(app)
      .post('/api/v1/transfers')
      .set('Authorization', `Bearer ${alice.tokens.accessToken}`)
      .set('Idempotency-Key', 'trf-to-reverse-0001')
      .send({
        sourceAccountId: aliceUsdId,
        destinationAccountId: bobUsdId,
        amountMinor: '3500',
        currencyCode: 'USD',
        description: 'Transfer to be reversed',
      })
      .expect(201);
    const transferId = (created.body as TransferResponseBody).data.transfer.id;
    const originalJournalId = (created.body as TransferResponseBody).data.transfer.journalId;

    // Customer cannot reverse a posted transfer (403)
    await request(app)
      .post(`/api/v1/transfers/${transferId}/reverse`)
      .set('Authorization', `Bearer ${alice.tokens.accessToken}`)
      .send({ reason: 'Customer self-reversal attempt' })
      .expect(403);

    // ADMIN reverses atomically
    const reversed = await request(app)
      .post(`/api/v1/transfers/${transferId}/reverse`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Approved dispute reversal' })
      .expect(200);

    const revBody = reversed.body as TransferResponseBody;
    expect(revBody.data.transfer.status).toBe('REVERSED');
    expect(revBody.data.transfer.reversalJournalId).toBeTruthy();

    // Original entries remain intact; balances return to original state
    expect(await prisma.ledgerEntry.count({ where: { journalId: originalJournalId } })).toBe(2);
    expect((await getAccountBalances(prisma, aliceUsdId)).ledgerBalanceMinor).toBe(10000n);
    expect((await getAccountBalances(prisma, bobUsdId)).ledgerBalanceMinor).toBe(0n);

    // Double reversal is rejected (409)
    await request(app)
      .post(`/api/v1/transfers/${transferId}/reverse`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Duplicate reversal attempt' })
      .expect(409);
  });

  it('lets only the sender, the recipient and staff look up a transfer', async () => {
    const { alice, bob, adminToken, aliceUsdId, bobUsdId } = await setupTransferFixtures();
    const strangerReg = await request(app)
      .post('/api/v1/auth/register')
      .send({
        email: 'stranger.trf@fincore.example',
        password: 'StrongPassword!123',
        fullName: 'Stranger Transfer',
      })
      .expect(201);
    const stranger = (strangerReg.body as AuthPayload).data;

    const created = await request(app)
      .post('/api/v1/transfers')
      .set('Authorization', `Bearer ${alice.tokens.accessToken}`)
      .set('Idempotency-Key', 'trf-lookup-0001')
      .send({
        sourceAccountId: aliceUsdId,
        destinationAccountId: bobUsdId,
        amountMinor: '100',
        currencyCode: 'USD',
        description: 'Transfer to be looked up',
      })
      .expect(201);
    const transferId = (created.body as TransferResponseBody).data.transfer.id;
    const path = `/api/v1/transfers/${transferId}`;

    for (const token of [alice.tokens.accessToken, bob.tokens.accessToken, adminToken]) {
      const found = await request(app)
        .get(path)
        .set('Authorization', `Bearer ${token}`)
        .expect(200);
      expect(found.body).toMatchObject({
        data: {
          transfer: {
            id: transferId,
            sourceAccountId: aliceUsdId,
            destinationAccountId: bobUsdId,
            amountMinor: '100',
          },
        },
      });
    }

    const refused = await request(app)
      .get(path)
      .set('Authorization', `Bearer ${stranger.tokens.accessToken}`)
      .expect(403);
    expect(refused.body).not.toHaveProperty('data');
    await request(app).get(path).expect(401);
  });

  it('rejects reversal when recipient has spent transferred funds and leaves original transfer, journal, and balances untouched', async () => {
    const { alice, bob, adminToken, aliceUsdId, bobUsdId, treasuryId } =
      await setupTransferFixtures();

    const created = await request(app)
      .post('/api/v1/transfers')
      .set('Authorization', `Bearer ${alice.tokens.accessToken}`)
      .set('Idempotency-Key', 'trf-spent-rev-0001')
      .send({
        sourceAccountId: aliceUsdId,
        destinationAccountId: bobUsdId,
        amountMinor: '4000',
        currencyCode: 'USD',
        description: 'Transfer before recipient spends funds',
      })
      .expect(201);
    const transfer = (created.body as TransferResponseBody).data.transfer;

    // Recipient (Bob) spends $25.00 of the $40.00 -> only $15.00 remains
    await request(app)
      .post('/api/v1/transfers')
      .set('Authorization', `Bearer ${bob.tokens.accessToken}`)
      .set('Idempotency-Key', 'trf-bob-spends-0001')
      .send({
        sourceAccountId: bobUsdId,
        destinationAccountId: treasuryId,
        amountMinor: '2500',
        currencyCode: 'USD',
        description: 'Bob spends funds',
      })
      .expect(201);

    const journalCountBefore = await prisma.ledgerJournal.count();
    const entryCountBefore = await prisma.ledgerEntry.count();

    const revRes = await request(app)
      .post(`/api/v1/transfers/${transfer.id}/reverse`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Dispute reversal after spend' })
      .expect(422);

    expect((revRes.body as { error: { code: string } }).error.code).toBe(
      'INSUFFICIENT_REVERSAL_FUNDS',
    );

    // Original transfer stays COMPLETED, original journal stays POSTED, zero reversal rows created, balances unchanged
    const transferAfter = await prisma.transfer.findUniqueOrThrow({ where: { id: transfer.id } });
    expect(transferAfter.status).toBe('COMPLETED');
    expect(transferAfter.reversalJournalId).toBeNull();

    const origJournalAfter = await prisma.ledgerJournal.findUniqueOrThrow({
      where: { id: transfer.journalId },
    });
    expect(origJournalAfter.status).toBe('POSTED');
    expect(await prisma.ledgerJournal.count()).toBe(journalCountBefore);
    expect(await prisma.ledgerEntry.count()).toBe(entryCountBefore);
    expect((await getAccountBalances(prisma, aliceUsdId)).ledgerBalanceMinor).toBe(6000n);
    expect((await getAccountBalances(prisma, bobUsdId)).ledgerBalanceMinor).toBe(1500n);
  });

  it('rejects reversal when active holds reduce recipient available balance below reversal amount', async () => {
    const { alice, adminToken, aliceUsdId, bobUsdId } = await setupTransferFixtures();

    const created = await request(app)
      .post('/api/v1/transfers')
      .set('Authorization', `Bearer ${alice.tokens.accessToken}`)
      .set('Idempotency-Key', 'trf-hold-rev-0001')
      .send({
        sourceAccountId: aliceUsdId,
        destinationAccountId: bobUsdId,
        amountMinor: '5000',
        currencyCode: 'USD',
        description: 'Transfer before active hold on recipient',
      })
      .expect(201);
    const transfer = (created.body as TransferResponseBody).data.transfer;

    // Active $20.00 hold on Bob's $50.00 wallet -> $30.00 available (< $50.00 reversal)
    await prisma.accountHold.create({
      data: {
        accountId: bobUsdId,
        referenceId: 'HOLD-BOB-20',
        amountMinor: 2000n,
        currencyCode: 'USD',
        status: 'ACTIVE',
        reason: 'Pending card auth on recipient',
      },
    });

    const journalCountBefore = await prisma.ledgerJournal.count();

    const revRes = await request(app)
      .post(`/api/v1/transfers/${transfer.id}/reverse`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Reversal blocked by active hold' })
      .expect(422);

    expect((revRes.body as { error: { code: string } }).error.code).toBe(
      'INSUFFICIENT_REVERSAL_FUNDS',
    );

    const transferAfter = await prisma.transfer.findUniqueOrThrow({ where: { id: transfer.id } });
    expect(transferAfter.status).toBe('COMPLETED');
    const origJournalAfter = await prisma.ledgerJournal.findUniqueOrThrow({
      where: { id: transfer.journalId },
    });
    expect(origJournalAfter.status).toBe('POSTED');
    expect(await prisma.ledgerJournal.count()).toBe(journalCountBefore);
    expect((await getAccountBalances(prisma, aliceUsdId)).ledgerBalanceMinor).toBe(5000n);
    expect((await getAccountBalances(prisma, bobUsdId)).ledgerBalanceMinor).toBe(5000n);
  });

  it('prevents concurrent duplicate reversal attempts from creating two compensating journals', async () => {
    const { alice, adminToken, aliceUsdId, bobUsdId } = await setupTransferFixtures();

    const created = await request(app)
      .post('/api/v1/transfers')
      .set('Authorization', `Bearer ${alice.tokens.accessToken}`)
      .set('Idempotency-Key', 'trf-conc-rev-0001')
      .send({
        sourceAccountId: aliceUsdId,
        destinationAccountId: bobUsdId,
        amountMinor: '3000',
        currencyCode: 'USD',
        description: 'Transfer for concurrent reversal test',
      })
      .expect(201);
    const transfer = (created.body as TransferResponseBody).data.transfer;

    const responses = await Promise.all(
      Array.from({ length: 3 }, (_, idx) =>
        request(app)
          .post(`/api/v1/transfers/${transfer.id}/reverse`)
          .set('Authorization', `Bearer ${adminToken}`)
          .send({ reason: `Concurrent reversal ${String(idx + 1)}` }),
      ),
    );

    const succeeded = responses.filter((r) => r.status === 200);
    const conflicts = responses.filter((r) => r.status === 409);

    expect(succeeded).toHaveLength(1);
    expect(conflicts).toHaveLength(2);

    const reversalJournals = await prisma.ledgerJournal.findMany({
      where: { reversalOfJournalId: transfer.journalId },
    });
    expect(reversalJournals).toHaveLength(1);
    expect((await getAccountBalances(prisma, aliceUsdId)).ledgerBalanceMinor).toBe(10000n);
    expect((await getAccountBalances(prisma, bobUsdId)).ledgerBalanceMinor).toBe(0n);
  });

  it('supports transactional idempotency on reversal (replays matching request, rejects conflicting reason with 409)', async () => {
    const { alice, adminToken, aliceUsdId, bobUsdId } = await setupTransferFixtures();

    const created = await request(app)
      .post('/api/v1/transfers')
      .set('Authorization', `Bearer ${alice.tokens.accessToken}`)
      .set('Idempotency-Key', 'trf-idem-rev-src-0001')
      .send({
        sourceAccountId: aliceUsdId,
        destinationAccountId: bobUsdId,
        amountMinor: '2000',
        currencyCode: 'USD',
        description: 'Transfer for idempotent reversal test',
      })
      .expect(201);
    const transferId = (created.body as TransferResponseBody).data.transfer.id;
    const revIdemKey = 'rev-idem-key-0001';

    const first = await request(app)
      .post(`/api/v1/transfers/${transferId}/reverse`)
      .set('Authorization', `Bearer ${adminToken}`)
      .set('Idempotency-Key', revIdemKey)
      .send({ reason: 'Approved chargeback reversal' })
      .expect(200);

    const replay = await request(app)
      .post(`/api/v1/transfers/${transferId}/reverse`)
      .set('Authorization', `Bearer ${adminToken}`)
      .set('Idempotency-Key', revIdemKey)
      .send({ reason: 'Approved chargeback reversal' })
      .expect(200);

    expect(replay.headers['x-idempotency-replayed']).toBe('true');
    expect((replay.body as TransferResponseBody).data.transfer.reversalJournalId).toBe(
      (first.body as TransferResponseBody).data.transfer.reversalJournalId,
    );

    // Conflicting reason with the same Idempotency-Key -> 409 IDEMPOTENCY_CONFLICT
    const conflict = await request(app)
      .post(`/api/v1/transfers/${transferId}/reverse`)
      .set('Authorization', `Bearer ${adminToken}`)
      .set('Idempotency-Key', revIdemKey)
      .send({ reason: 'Different reversal reason' })
      .expect(409);

    expect((conflict.body as { error: { code: string } }).error.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(await prisma.ledgerJournal.count({ where: { journalType: 'REVERSAL' } })).toBe(1);
  });
});
