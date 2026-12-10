import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config/env.js';
import { createPrismaClient } from '../src/db/client.js';
import { getAccountBalances } from '../src/db/ledger.js';
import { sha256Hex } from '../src/lib/crypto.js';
import {
  computeWebhookHmacSignature,
  SandboxMockPaymentProvider,
} from '../src/payments/provider.interface.js';
import { initiatePayment } from '../src/services/payment.service.js';
import { assertTestDatabase, requireTestDatabaseUrl } from './helpers/test-database.js';

const WEBHOOK_SECRET = 'test_webhook_signing_secret_at_least_32_chars_0001';
const JWT_ACCESS_SECRET = 'test_access_secret_at_least_32_characters_long_0001';
const JWT_REFRESH_SECRET = 'test_refresh_secret_at_least_32_characters_long_0002';
const DATABASE_URL = requireTestDatabaseUrl();

const testConfig = loadConfig({
  NODE_ENV: 'test',
  LOG_LEVEL: 'error',
  BACKEND_PORT: '4003',
  DATABASE_URL,
  JWT_ACCESS_SECRET,
  JWT_REFRESH_SECRET,
  JWT_ACCESS_TTL: '15m',
  JWT_REFRESH_TTL: '7d',
  CORS_ALLOWED_ORIGINS: 'http://localhost:3000',
  PAYMENT_WEBHOOK_SECRET: WEBHOOK_SECRET,
  PAYMENT_WEBHOOK_REPLAY_WINDOW_SECONDS: '300',
});

class CountingSandboxProvider extends SandboxMockPaymentProvider {
  public initiateCalls = 0;

  public constructor() {
    super({
      webhookSecret: WEBHOOK_SECRET,
      replayWindowSeconds: testConfig.PAYMENT_WEBHOOK_REPLAY_WINDOW_SECONDS,
    });
  }

  public override initiatePayment(
    input: Parameters<SandboxMockPaymentProvider['initiatePayment']>[0],
  ): ReturnType<SandboxMockPaymentProvider['initiatePayment']> {
    this.initiateCalls += 1;
    return super.initiatePayment(input);
  }
}

const prisma = createPrismaClient();
const provider = new CountingSandboxProvider();
const app = createApp({ prisma, config: testConfig, paymentProvider: provider });

interface AuthPayload {
  data: {
    user: {
      id: string;
      email: string;
      role: 'CUSTOMER' | 'ADMIN';
      customerId: string | null;
    };
    tokens: { accessToken: string; refreshToken: string };
  };
}

interface PaymentView {
  id: string;
  referenceId: string;
  accountId: string;
  providerName: string;
  providerMode: string;
  providerReference: string | null;
  amountMinor: string;
  currencyCode: string;
  status: string;
  journalId: string | null;
  failureReason: string | null;
  description: string;
  correlationId: string;
  createdAt: string;
}

async function resetAllTables(): Promise<void> {
  await assertTestDatabase(prisma);
  await prisma.$executeRawUnsafe(`
    TRUNCATE TABLE
      webhook_events,
      notification_outbox,
      payments,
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

async function registerCustomer(email: string): Promise<AuthPayload['data']> {
  const response = await request(app)
    .post('/api/v1/auth/register')
    .send({
      email,
      password: 'StrongPassword!123',
      fullName: 'Payment Test User',
    })
    .expect(201);
  return (response.body as AuthPayload).data;
}

async function setupPaymentFixtures(): Promise<{
  alice: AuthPayload['data'];
  bob: AuthPayload['data'];
  clearingId: string;
  walletId: string;
  frozenWalletId: string;
  closedWalletId: string;
  jpyWalletId: string;
}> {
  await prisma.currency.createMany({
    data: [
      { code: 'USD', name: 'US Dollar', minorUnits: 2 },
      { code: 'JPY', name: 'Japanese Yen', minorUnits: 0 },
    ],
  });

  const alice = await registerCustomer('alice.pay@fincore.example');
  const bob = await registerCustomer('bob.pay@fincore.example');

  const clearing = await prisma.financialAccount.create({
    data: {
      accountNumber: 'SYS-CLEAR-USD-PAY',
      accountType: 'SYSTEM_CLEARING',
      normalBalance: 'DEBIT',
      currencyCode: 'USD',
      allowNegativeBalance: true,
    },
  });
  const wallet = await prisma.financialAccount.create({
    data: {
      accountNumber: 'WAL-ALICE-USD-PAY',
      customerId: alice.user.customerId,
      accountType: 'CUSTOMER_WALLET',
      normalBalance: 'CREDIT',
      currencyCode: 'USD',
    },
  });
  const frozenWallet = await prisma.financialAccount.create({
    data: {
      accountNumber: 'WAL-ALICE-FROZEN-PAY',
      customerId: alice.user.customerId,
      accountType: 'CUSTOMER_WALLET',
      normalBalance: 'CREDIT',
      currencyCode: 'USD',
      status: 'FROZEN',
    },
  });
  const closedWallet = await prisma.financialAccount.create({
    data: {
      accountNumber: 'WAL-ALICE-CLOSED-PAY',
      customerId: alice.user.customerId,
      accountType: 'CUSTOMER_WALLET',
      normalBalance: 'CREDIT',
      currencyCode: 'USD',
      status: 'CLOSED',
    },
  });
  const jpyWallet = await prisma.financialAccount.create({
    data: {
      accountNumber: 'WAL-ALICE-JPY-PAY',
      customerId: alice.user.customerId,
      accountType: 'CUSTOMER_WALLET',
      normalBalance: 'CREDIT',
      currencyCode: 'JPY',
    },
  });

  return {
    alice,
    bob,
    clearingId: clearing.id,
    walletId: wallet.id,
    frozenWalletId: frozenWallet.id,
    closedWalletId: closedWallet.id,
    jpyWalletId: jpyWallet.id,
  };
}

async function createPayment(
  accessToken: string,
  idempotencyKey: string,
  accountId: string,
  overrides: Partial<{
    amountMinor: string;
    currencyCode: string;
    description: string;
    simulateFailure: boolean;
  }> = {},
): Promise<PaymentView> {
  const response = await request(app)
    .post('/api/v1/payments')
    .set('Authorization', `Bearer ${accessToken}`)
    .set('Idempotency-Key', idempotencyKey)
    .send({
      accountId,
      amountMinor: '2500',
      currencyCode: 'USD',
      description: 'Sandbox wallet deposit',
      ...overrides,
    });
  return (response.body as { data: { payment: PaymentView } }).data.payment;
}

function sendRawWebhook(
  rawBody: string,
  options: {
    timestamp?: number;
    signature?: string;
  } = {},
): request.Test {
  const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000);
  const signature =
    options.signature ??
    `sha256=${computeWebhookHmacSignature(WEBHOOK_SECRET, timestamp, rawBody)}`;
  return request(app)
    .post('/api/v1/webhooks/sandbox_mock')
    .set('Content-Type', 'application/json')
    .set('X-Webhook-Timestamp', String(timestamp))
    .set('X-Webhook-Signature', signature)
    .send(rawBody);
}

function webhookPayload(
  payment: PaymentView,
  eventId: string,
  overrides: Partial<{
    eventType: 'payment.succeeded' | 'payment.failed' | 'payment.cancelled';
    providerReference: string;
    amountMinor: string;
    currencyCode: string;
    failureReason: string;
  }> = {},
): Record<string, string> {
  return {
    eventId,
    eventType: 'payment.succeeded',
    providerReference: payment.providerReference ?? '',
    amountMinor: payment.amountMinor,
    currencyCode: payment.currencyCode,
    ...overrides,
  };
}

describe('FinCore Milestone 4 Stage A — payment, webhook & notification hardening', () => {
  beforeAll(async () => {
    await prisma.$connect();
  });

  beforeEach(async () => {
    await resetAllTables();
    provider.initiateCalls = 0;
  });

  afterAll(async () => {
    await resetAllTables();
    await prisma.$disconnect();
  });

  describe('A. Webhook secret configuration', () => {
    it('fails fast for a missing, short, low-entropy, or known placeholder webhook secret', () => {
      const base = {
        DATABASE_URL,
        JWT_ACCESS_SECRET,
        JWT_REFRESH_SECRET,
      };

      expect(() => loadConfig(base)).toThrow(/PAYMENT_WEBHOOK_SECRET/);
      expect(() => loadConfig({ ...base, PAYMENT_WEBHOOK_SECRET: 'short' })).toThrow(
        /PAYMENT_WEBHOOK_SECRET/,
      );
      expect(() =>
        loadConfig({
          ...base,
          PAYMENT_WEBHOOK_SECRET: 'sandbox_mock_webhook_signing_secret_0001',
        }),
      ).toThrow(/PAYMENT_WEBHOOK_SECRET/);
      expect(() => loadConfig({ ...base, PAYMENT_WEBHOOK_SECRET: 'a'.repeat(64) })).toThrow(
        /PAYMENT_WEBHOOK_SECRET/,
      );

      const configured = loadConfig({
        ...base,
        PAYMENT_WEBHOOK_SECRET: WEBHOOK_SECRET,
      });
      expect(configured.PAYMENT_WEBHOOK_SECRET).toBe(WEBHOOK_SECRET);
    });

    it('never includes the supplied secret value in configuration errors', () => {
      const weak = 'sandbox_mock_webhook_signing_secret_0001';
      try {
        loadConfig({
          DATABASE_URL,
          JWT_ACCESS_SECRET,
          JWT_REFRESH_SECRET,
          PAYMENT_WEBHOOK_SECRET: weak,
        });
        expect.unreachable('loadConfig should have thrown');
      } catch (err) {
        expect(String(err)).not.toContain(weak);
      }
    });
  });

  describe('B. Outbound payment idempotency', () => {
    it('replays a duplicate initiation without a second provider call and rejects payload conflicts', async () => {
      const { alice, walletId } = await setupPaymentFixtures();
      const key = 'pay-idem-duplicate-0001';

      const first = await createPayment(alice.tokens.accessToken, key, walletId);
      expect(first.status).toBe('PENDING');
      expect(first.providerReference).toBe(`SBX-${first.referenceId}`);

      const replayResponse = await request(app)
        .post('/api/v1/payments')
        .set('Authorization', `Bearer ${alice.tokens.accessToken}`)
        .set('Idempotency-Key', key)
        .send({
          accountId: walletId,
          amountMinor: '2500',
          currencyCode: 'USD',
          description: 'Sandbox wallet deposit',
        })
        .expect(201);

      expect(replayResponse.headers['x-idempotency-replayed']).toBe('true');
      expect((replayResponse.body as { data: { payment: PaymentView } }).data.payment.id).toBe(
        first.id,
      );
      expect(provider.initiateCalls).toBe(1);
      expect(await prisma.payment.count()).toBe(1);

      const conflict = await request(app)
        .post('/api/v1/payments')
        .set('Authorization', `Bearer ${alice.tokens.accessToken}`)
        .set('Idempotency-Key', key)
        .send({
          accountId: walletId,
          amountMinor: '9999',
          currencyCode: 'USD',
          description: 'Sandbox wallet deposit',
        })
        .expect(409);

      expect((conflict.body as { error: { code: string } }).error.code).toBe(
        'IDEMPOTENCY_CONFLICT',
      );
      expect(provider.initiateCalls).toBe(1);
      expect(await prisma.payment.count()).toBe(1);
    });

    it('recovers safely when the provider accepted but database persistence failed', async () => {
      const { alice, walletId } = await setupPaymentFixtures();
      const key = 'pay-provider-db-failure-0001';
      const auth = {
        userId: alice.user.id,
        email: alice.user.email,
        role: alice.user.role,
        customerId: alice.user.customerId,
      };

      await expect(
        initiatePayment(prisma, provider, {
          auth,
          idempotencyKey: key,
          accountId: walletId,
          amountMinor: 2500n,
          currencyCode: 'USD',
          description: 'Persistence failure recovery test',
          correlationId: 'corr-pay-persist-fail',
          afterProviderInitiatedHook: () =>
            Promise.reject(new Error('Simulated database persistence outage')),
        }),
      ).rejects.toThrow(/Simulated database persistence outage/);

      const afterFailure = await prisma.payment.findFirstOrThrow();
      expect(afterFailure.status).toBe('CREATED');
      expect(afterFailure.providerReference).toBeNull();
      expect(provider.initiateCalls).toBe(1);
      const failedKey = await prisma.idempotencyKey.findFirstOrThrow();
      expect(failedKey.status).toBe('FAILED');

      const recovered = await initiatePayment(prisma, provider, {
        auth,
        idempotencyKey: key,
        accountId: walletId,
        amountMinor: 2500n,
        currencyCode: 'USD',
        description: 'Persistence failure recovery test',
        correlationId: 'corr-pay-persist-retry',
      });

      expect(recovered.statusCode).toBe(201);
      expect(recovered.body.data.payment.id).toBe(afterFailure.id);
      expect(recovered.body.data.payment.status).toBe('PENDING');
      expect(provider.initiateCalls).toBe(2);
      expect(await prisma.payment.count()).toBe(1);

      const recoveredPayment = await prisma.payment.findUniqueOrThrow({
        where: { id: afterFailure.id },
      });
      expect(recoveredPayment.providerReference).toBe(`SBX-${recoveredPayment.referenceId}`);
      const completedKey = await prisma.idempotencyKey.findFirstOrThrow();
      expect(completedKey.status).toBe('COMPLETED');
    });

    /**
     * Regression for the "provider accepted, database persistence failed" recovery path
     * across a provider instance restart.
     *
     * IMPORTANT LIMITATION: the sandbox adapter keeps its idempotency cache in memory.
     * Recreating the instance deliberately drops that cache, yet the retry still
     * produces the same provider reference because the durable FinCore `referenceId`
     * is used as the deterministic sandbox reference. This test proves LOCAL recovery
     * determinism (one payment row, one settlement, no duplicate ledger posting); it
     * does NOT prove that a real external provider would deduplicate after losing its
     * own state. Real deduplication depends on the live provider honouring the
     * outbound idempotency key across process failures.
     */
    it('recovers with a recreated sandbox provider after persistence failure, then settles exactly once', async () => {
      const { alice, clearingId, walletId } = await setupPaymentFixtures();
      const key = 'pay-provider-restart-recovery-0001';
      const auth = {
        userId: alice.user.id,
        email: alice.user.email,
        role: alice.user.role,
        customerId: alice.user.customerId,
      };

      // Two separate instances model a process restart: the second starts with an
      // empty in-memory idempotency cache.
      const providerBeforeRestart = new CountingSandboxProvider();
      const providerAfterRestart = new CountingSandboxProvider();

      // Phase 1: the provider accepts, then persistence of the provider result fails.
      await expect(
        initiatePayment(prisma, providerBeforeRestart, {
          auth,
          idempotencyKey: key,
          accountId: walletId,
          amountMinor: 2500n,
          currencyCode: 'USD',
          description: 'Provider restart recovery test',
          correlationId: 'corr-provider-restart-fail',
          afterProviderInitiatedHook: () =>
            Promise.reject(new Error('Simulated persistence outage after provider acceptance')),
        }),
      ).rejects.toThrow(/Simulated persistence outage after provider acceptance/);

      expect(providerBeforeRestart.initiateCalls).toBe(1);
      expect(await prisma.payment.count()).toBe(1);
      expect(await prisma.ledgerJournal.count()).toBe(0);
      expect(await prisma.ledgerEntry.count()).toBe(0);

      // Phase 2: the durable payment anchor and stable reference survive the failure.
      const durableBeforeRetry = await prisma.payment.findFirstOrThrow();
      expect(durableBeforeRetry.status).toBe('CREATED');
      expect(durableBeforeRetry.providerReference).toBeNull();
      expect(durableBeforeRetry.referenceId).toMatch(/^PAY-/);
      const failedKey = await prisma.idempotencyKey.findFirstOrThrow();
      expect(failedKey.status).toBe('FAILED');

      // Phase 3: retry with a freshly constructed provider instance, same key/payload.
      const recovered = await initiatePayment(prisma, providerAfterRestart, {
        auth,
        idempotencyKey: key,
        accountId: walletId,
        amountMinor: 2500n,
        currencyCode: 'USD',
        description: 'Provider restart recovery test',
        correlationId: 'corr-provider-restart-retry',
      });

      // The fresh instance was actually invoked (its cache was empty), and its
      // deterministic reference agrees with the durable reference.
      expect(providerAfterRestart.initiateCalls).toBe(1);
      expect(recovered.replayed).toBe(false);
      expect(recovered.statusCode).toBe(201);
      expect(recovered.body.data.payment.id).toBe(durableBeforeRetry.id);
      expect(recovered.body.data.payment.referenceId).toBe(durableBeforeRetry.referenceId);
      expect(recovered.body.data.payment.status).toBe('PENDING');
      expect(recovered.body.data.payment.providerReference).toBe(
        `SBX-${durableBeforeRetry.referenceId}`,
      );
      expect(await prisma.payment.count()).toBe(1);
      expect(await prisma.ledgerJournal.count()).toBe(0);
      expect(await prisma.ledgerEntry.count()).toBe(0);

      // Phase 4: the verified success webhook settles exactly one balanced journal.
      const successRawBody = JSON.stringify(
        webhookPayload(recovered.body.data.payment, 'evt-provider-restart-success-0001'),
      );
      const firstDelivery = await sendRawWebhook(successRawBody).expect(200);
      expect((firstDelivery.body as { data: { status: string } }).data.status).toBe('processed');

      const settled = await prisma.payment.findUniqueOrThrow({
        where: { id: durableBeforeRetry.id },
      });
      expect(settled.status).toBe('SUCCEEDED');
      expect(settled.journalId).not.toBeNull();

      const journals = await prisma.ledgerJournal.findMany({
        include: { entries: { orderBy: { lineNumber: 'asc' } } },
      });
      expect(journals).toHaveLength(1);
      const journal = journals[0];
      expect(journal?.status).toBe('POSTED');
      expect(journal?.entries).toHaveLength(2);
      if (!journal) {
        throw new Error('Expected exactly one settlement journal');
      }
      const debits = journal.entries.filter((entry) => entry.direction === 'DEBIT');
      const credits = journal.entries.filter((entry) => entry.direction === 'CREDIT');
      expect(debits).toHaveLength(1);
      expect(credits).toHaveLength(1);
      expect(debits[0]?.accountId).toBe(clearingId);
      expect(credits[0]?.accountId).toBe(walletId);
      expect(debits.reduce((sum, entry) => sum + entry.amountMinor, 0n)).toBe(2500n);
      expect(credits.reduce((sum, entry) => sum + entry.amountMinor, 0n)).toBe(2500n);
      expect(await prisma.ledgerEntry.count()).toBe(2);
      expect((await getAccountBalances(prisma, walletId)).ledgerBalanceMinor).toBe(2500n);

      // Phase 5: replaying the identical webhook must not post a second journal.
      const replayDelivery = await sendRawWebhook(successRawBody).expect(200);
      expect((replayDelivery.body as { data: { status: string } }).data.status).toBe(
        'already_processed',
      );
      expect(await prisma.webhookEvent.count()).toBe(1);
      expect(await prisma.payment.count()).toBe(1);
      expect(await prisma.ledgerJournal.count()).toBe(1);
      expect(await prisma.ledgerEntry.count()).toBe(2);
      expect((await getAccountBalances(prisma, walletId)).ledgerBalanceMinor).toBe(2500n);

      const completedKey = await prisma.idempotencyKey.findFirstOrThrow();
      expect(completedKey.status).toBe('COMPLETED');
    });

    it('returns a declined sandbox payment as a replayed 422 without ledger settlement', async () => {
      const { alice, walletId } = await setupPaymentFixtures();
      const key = 'pay-provider-decline-0001';

      const response = await request(app)
        .post('/api/v1/payments')
        .set('Authorization', `Bearer ${alice.tokens.accessToken}`)
        .set('Idempotency-Key', key)
        .send({
          accountId: walletId,
          amountMinor: '2500',
          currencyCode: 'USD',
          description: 'Sandbox wallet deposit',
          simulateFailure: true,
        })
        .expect(422);

      const payment = (response.body as { data: { payment: PaymentView } }).data.payment;
      expect(payment.status).toBe('FAILED');

      const replay = await request(app)
        .post('/api/v1/payments')
        .set('Authorization', `Bearer ${alice.tokens.accessToken}`)
        .set('Idempotency-Key', key)
        .send({
          accountId: walletId,
          amountMinor: '2500',
          currencyCode: 'USD',
          description: 'Sandbox wallet deposit',
          simulateFailure: true,
        })
        .expect(422);

      expect(replay.headers['x-idempotency-replayed']).toBe('true');
      expect(provider.initiateCalls).toBe(1);
      expect(await prisma.ledgerJournal.count()).toBe(0);
    });
  });

  describe('C. Webhook payload integrity', () => {
    it('processes an identical retry of the same event ID idempotently', async () => {
      const { alice, walletId } = await setupPaymentFixtures();
      const payment = await createPayment(alice.tokens.accessToken, 'pay-wh-dup-0001', walletId);
      const payload = webhookPayload(payment, 'evt-identical-0001');
      const rawBody = JSON.stringify(payload);

      const first = await sendRawWebhook(rawBody).expect(200);
      expect((first.body as { data: { status: string } }).data.status).toBe('processed');

      const second = await sendRawWebhook(rawBody).expect(200);
      expect((second.body as { data: { status: string } }).data.status).toBe('already_processed');

      const storedPayment = await prisma.payment.findUniqueOrThrow({
        where: { id: payment.id },
      });
      expect(storedPayment.status).toBe('SUCCEEDED');
      expect(await prisma.ledgerJournal.count()).toBe(1);
      expect(await prisma.ledgerEntry.count()).toBe(2);
      expect((await getAccountBalances(prisma, walletId)).ledgerBalanceMinor).toBe(2500n);
    });

    it('rejects the same event ID with a different signed payload and preserves the original snapshot', async () => {
      const { alice, walletId } = await setupPaymentFixtures();
      const payment = await createPayment(alice.tokens.accessToken, 'pay-wh-mutate-0001', walletId);
      const original = webhookPayload(payment, 'evt-mutated-0001');
      await sendRawWebhook(JSON.stringify(original)).expect(200);

      const mutated = {
        ...original,
        amountMinor: '9999',
      };
      const rejected = await sendRawWebhook(JSON.stringify(mutated)).expect(409);
      expect((rejected.body as { error: { code: string } }).error.code).toBe(
        'WEBHOOK_PAYLOAD_MISMATCH',
      );

      const storedEvent = await prisma.webhookEvent.findFirstOrThrow({
        where: { externalEventId: 'evt-mutated-0001' },
      });
      expect(storedEvent.payloadHash).toBe(sha256Hex(JSON.stringify(original)));
      expect((storedEvent.payload as { amountMinor: string }).amountMinor).toBe('2500');
      expect(storedEvent.processingStatus).toBe('PROCESSED');
      expect(await prisma.ledgerJournal.count()).toBe(1);
      expect(await prisma.ledgerEntry.count()).toBe(2);

      const mismatchAudit = await prisma.auditEvent.findFirst({
        where: { action: 'WEBHOOK_PAYLOAD_MISMATCH' },
      });
      expect(mismatchAudit).not.toBeNull();
    });

    it('serializes concurrent duplicate webhook deliveries into exactly one settlement', async () => {
      const { alice, walletId } = await setupPaymentFixtures();
      const payment = await createPayment(alice.tokens.accessToken, 'pay-wh-race-0001', walletId);
      const rawBody = JSON.stringify(webhookPayload(payment, 'evt-concurrent-0001'));

      const responses = await Promise.all(Array.from({ length: 3 }, () => sendRawWebhook(rawBody)));
      for (const response of responses) {
        expect(response.status).toBe(200);
      }

      const storedPayment = await prisma.payment.findUniqueOrThrow({
        where: { id: payment.id },
      });
      expect(storedPayment.status).toBe('SUCCEEDED');
      expect(
        await prisma.webhookEvent.count({ where: { externalEventId: 'evt-concurrent-0001' } }),
      ).toBe(1);
      expect(await prisma.ledgerJournal.count()).toBe(1);
      expect(await prisma.ledgerEntry.count()).toBe(2);
      expect((await getAccountBalances(prisma, walletId)).ledgerBalanceMinor).toBe(2500n);
    });

    it('rejects invalid signatures and expired timestamps before persisting an event', async () => {
      const { alice, walletId } = await setupPaymentFixtures();
      const payment = await createPayment(alice.tokens.accessToken, 'pay-wh-auth-0001', walletId);
      const rawBody = JSON.stringify(webhookPayload(payment, 'evt-auth-0001'));

      const invalid = await sendRawWebhook(rawBody, {
        signature: `sha256=${'a'.repeat(64)}`,
      }).expect(401);
      expect((invalid.body as { error: { code: string } }).error.code).toBe(
        'INVALID_WEBHOOK_SIGNATURE',
      );

      const expired = await sendRawWebhook(rawBody, {
        timestamp: Math.floor(Date.now() / 1000) - 1000,
      }).expect(400);
      expect((expired.body as { error: { code: string } }).error.code).toBe('VALIDATION_ERROR');

      expect(await prisma.webhookEvent.count()).toBe(0);
      expect(await prisma.ledgerJournal.count()).toBe(0);
    });

    it('retries a previously failed identical webhook after the blocking condition is removed', async () => {
      const { alice, walletId } = await setupPaymentFixtures();
      const payment = await createPayment(alice.tokens.accessToken, 'pay-wh-retry-0001', walletId);
      const rawBody = JSON.stringify(webhookPayload(payment, 'evt-failed-retry-0001'));

      await prisma.financialAccount.update({
        where: { id: walletId },
        data: { status: 'FROZEN' },
      });

      const blocked = await sendRawWebhook(rawBody).expect(422);
      expect((blocked.body as { error: { code: string } }).error.code).toBe('ACCOUNT_NOT_ACTIVE');
      expect((await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } })).status).toBe(
        'PENDING',
      );
      expect(await prisma.ledgerJournal.count()).toBe(0);

      await prisma.financialAccount.update({
        where: { id: walletId },
        data: { status: 'ACTIVE' },
      });

      const retried = await sendRawWebhook(rawBody).expect(200);
      expect((retried.body as { data: { status: string } }).data.status).toBe('processed');
      expect((await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } })).status).toBe(
        'SUCCEEDED',
      );
      expect(await prisma.ledgerJournal.count()).toBe(1);
      expect((await getAccountBalances(prisma, walletId)).ledgerBalanceMinor).toBe(2500n);
    });
  });

  describe('D/E. Settlement, account revalidation & public responses', () => {
    it('posts a balanced two-entry ledger settlement and links the POSTED journal', async () => {
      const { alice, clearingId, walletId } = await setupPaymentFixtures();
      const payment = await createPayment(alice.tokens.accessToken, 'pay-settle-0001', walletId);

      await sendRawWebhook(JSON.stringify(webhookPayload(payment, 'evt-settle-0001'))).expect(200);

      const settled = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
      expect(settled.status).toBe('SUCCEEDED');
      expect(settled.journalId).not.toBeNull();
      expect(settled.succeededAt).not.toBeNull();

      const journal = await prisma.ledgerJournal.findUniqueOrThrow({
        where: { id: settled.journalId ?? '' },
        include: { entries: { orderBy: { lineNumber: 'asc' } } },
      });
      expect(journal.status).toBe('POSTED');
      expect(journal.journalType).toBe('DEPOSIT');
      expect(journal.entries).toHaveLength(2);
      expect(journal.entries[0]?.accountId).toBe(clearingId);
      expect(journal.entries[0]?.direction).toBe('DEBIT');
      expect(journal.entries[0]?.amountMinor).toBe(2500n);
      expect(journal.entries[1]?.accountId).toBe(walletId);
      expect(journal.entries[1]?.direction).toBe('CREDIT');
      expect(journal.entries[1]?.amountMinor).toBe(2500n);

      const totalDebits = journal.entries
        .filter((entry) => entry.direction === 'DEBIT')
        .reduce((sum, entry) => sum + entry.amountMinor, 0n);
      const totalCredits = journal.entries
        .filter((entry) => entry.direction === 'CREDIT')
        .reduce((sum, entry) => sum + entry.amountMinor, 0n);
      expect(totalDebits).toBe(totalCredits);
      expect((await getAccountBalances(prisma, walletId)).ledgerBalanceMinor).toBe(2500n);
    });

    it('rejects currency mismatches, frozen accounts, and closed accounts at initiation', async () => {
      const { alice, walletId, frozenWalletId, closedWalletId } = await setupPaymentFixtures();

      const currencyMismatch = await request(app)
        .post('/api/v1/payments')
        .set('Authorization', `Bearer ${alice.tokens.accessToken}`)
        .set('Idempotency-Key', 'pay-bad-currency-0001')
        .send({
          accountId: walletId,
          amountMinor: '2500',
          currencyCode: 'JPY',
          description: 'Currency mismatch',
        })
        .expect(422);
      expect((currencyMismatch.body as { error: { code: string } }).error.code).toBe(
        'CURRENCY_MISMATCH',
      );

      const frozen = await request(app)
        .post('/api/v1/payments')
        .set('Authorization', `Bearer ${alice.tokens.accessToken}`)
        .set('Idempotency-Key', 'pay-frozen-0001')
        .send({
          accountId: frozenWalletId,
          amountMinor: '2500',
          currencyCode: 'USD',
          description: 'Frozen account',
        })
        .expect(422);
      expect((frozen.body as { error: { code: string } }).error.code).toBe('ACCOUNT_NOT_ACTIVE');

      const closed = await request(app)
        .post('/api/v1/payments')
        .set('Authorization', `Bearer ${alice.tokens.accessToken}`)
        .set('Idempotency-Key', 'pay-closed-0001')
        .send({
          accountId: closedWalletId,
          amountMinor: '2500',
          currencyCode: 'USD',
          description: 'Closed account',
        })
        .expect(422);
      expect((closed.body as { error: { code: string } }).error.code).toBe('ACCOUNT_NOT_ACTIVE');
      expect(await prisma.payment.count()).toBe(0);
    });

    it('revalidates the target account inside settlement and rejects a frozen credit target', async () => {
      const { alice, walletId } = await setupPaymentFixtures();
      const payment = await createPayment(
        alice.tokens.accessToken,
        'pay-settle-frozen-0001',
        walletId,
      );

      await prisma.financialAccount.update({
        where: { id: walletId },
        data: { status: 'FROZEN' },
      });

      const response = await sendRawWebhook(
        JSON.stringify(webhookPayload(payment, 'evt-settle-frozen-0001')),
      ).expect(422);
      expect((response.body as { error: { code: string } }).error.code).toBe('ACCOUNT_NOT_ACTIVE');

      const stored = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
      expect(stored.status).toBe('PENDING');
      expect(stored.journalId).toBeNull();
      expect(await prisma.ledgerJournal.count()).toBe(0);
    });

    it('returns only explicitly selected public payment fields on create, list, and detail', async () => {
      const { alice, bob, walletId } = await setupPaymentFixtures();
      const created = await createPayment(alice.tokens.accessToken, 'pay-public-0001', walletId);

      const forbidden = ['idempotencyKeyId', 'initiatedByUserId', 'clearingAccountId', 'updatedAt'];
      for (const field of forbidden) {
        expect(created).not.toHaveProperty(field);
      }

      const list = await request(app)
        .get('/api/v1/payments')
        .set('Authorization', `Bearer ${alice.tokens.accessToken}`)
        .expect(200);
      const items = (list.body as { data: { items: PaymentView[] } }).data.items;
      expect(items).toHaveLength(1);
      for (const field of forbidden) {
        expect(items[0]).not.toHaveProperty(field);
      }

      const detail = await request(app)
        .get(`/api/v1/payments/${created.id}`)
        .set('Authorization', `Bearer ${alice.tokens.accessToken}`)
        .expect(200);
      const detailPayment = (detail.body as { data: { payment: PaymentView } }).data.payment;
      for (const field of forbidden) {
        expect(detailPayment).not.toHaveProperty(field);
      }

      await request(app)
        .get(`/api/v1/payments/${created.id}`)
        .set('Authorization', `Bearer ${bob.tokens.accessToken}`)
        .expect(403);

      const bobList = await request(app)
        .get('/api/v1/payments')
        .set('Authorization', `Bearer ${bob.tokens.accessToken}`)
        .expect(200);
      expect((bobList.body as { data: { items: PaymentView[] } }).data.items).toHaveLength(0);
    });
  });

  describe('F. Database invariants', () => {
    it('rejects tampered payment identities, invalid success state, and cross-currency rows', async () => {
      const { alice, clearingId, walletId } = await setupPaymentFixtures();
      const payment = await createPayment(
        alice.tokens.accessToken,
        'pay-db-invariants-0001',
        walletId,
      );

      await expect(
        prisma.payment.update({
          where: { id: payment.id },
          data: { referenceId: 'PAY-TAMPERED' },
        }),
      ).rejects.toThrow(/immutable/);

      await expect(
        prisma.payment.update({
          where: { id: payment.id },
          data: { providerReference: 'SBX-TAMPERED' },
        }),
      ).rejects.toThrow(/immutable/);

      await expect(
        prisma.payment.update({
          where: { id: payment.id },
          data: { status: 'SUCCEEDED', succeededAt: new Date(), journalId: null },
        }),
      ).rejects.toThrow();

      const idempotencyKey = await prisma.idempotencyKey.create({
        data: {
          scope: 'db-invariant-test',
          key: 'db-invariant-test-0001',
          requestHash: 'a'.repeat(64),
          status: 'IN_PROGRESS',
          expiresAt: new Date(Date.now() + 3_600_000),
        },
      });

      await expect(
        prisma.payment.create({
          data: {
            referenceId: 'PAY-BAD-CURRENCY',
            idempotencyKeyId: idempotencyKey.id,
            accountId: walletId,
            clearingAccountId: clearingId,
            initiatedByUserId: alice.user.id,
            providerName: 'sandbox_mock',
            amountMinor: 100n,
            currencyCode: 'JPY',
            status: 'CREATED',
            description: 'Cross-currency payment must fail',
            correlationId: 'corr-db-invariant',
          },
        }),
      ).rejects.toThrow();

      expect(await prisma.payment.count()).toBe(1);
    });

    it('rejects mutation of a stored webhook payload snapshot', async () => {
      const { alice, walletId } = await setupPaymentFixtures();
      const payment = await createPayment(
        alice.tokens.accessToken,
        'pay-db-webhook-0001',
        walletId,
      );
      await sendRawWebhook(JSON.stringify(webhookPayload(payment, 'evt-db-webhook-0001'))).expect(
        200,
      );

      const event = await prisma.webhookEvent.findFirstOrThrow({
        where: { externalEventId: 'evt-db-webhook-0001' },
      });

      await expect(
        prisma.webhookEvent.update({
          where: { id: event.id },
          data: { payloadHash: 'b'.repeat(64) },
        }),
      ).rejects.toThrow(/immutable/);
    });
  });
});
