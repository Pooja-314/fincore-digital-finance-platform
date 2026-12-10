import request from 'supertest';
import {
  ReconciliationIssueType,
  ReconciliationSeverity,
  ReconciliationTrigger,
} from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config/env.js';
import { createPrismaClient } from '../src/db/client.js';
import { getAccountBalances, postLedgerJournal } from '../src/db/ledger.js';
import { sha256Hex } from '../src/lib/crypto.js';
import {
  computeWebhookHmacSignature,
  SandboxMockPaymentProvider,
} from '../src/payments/provider.interface.js';
import {
  DiscrepancyCollector,
  collectReconciliationSnapshot,
  evaluateJournalIntegrity,
  runAndPersistReconciliation,
} from '../src/services/reconciliation.service.js';
import { assertTestDatabase, requireTestDatabaseUrl } from './helpers/test-database.js';

const WEBHOOK_SECRET = 'test_webhook_signing_secret_at_least_32_chars_recon';
const JWT_ACCESS_SECRET = 'test_access_secret_at_least_32_characters_long_recon1';
const JWT_REFRESH_SECRET = 'test_refresh_secret_at_least_32_characters_long_recon2';
const DATABASE_URL = requireTestDatabaseUrl();

const testConfig = loadConfig({
  NODE_ENV: 'test',
  LOG_LEVEL: 'error',
  BACKEND_PORT: '4004',
  DATABASE_URL,
  JWT_ACCESS_SECRET,
  JWT_REFRESH_SECRET,
  JWT_ACCESS_TTL: '15m',
  JWT_REFRESH_TTL: '7d',
  CORS_ALLOWED_ORIGINS: 'http://localhost:3000',
  PAYMENT_WEBHOOK_SECRET: WEBHOOK_SECRET,
  PAYMENT_WEBHOOK_REPLAY_WINDOW_SECONDS: '300',
  RECONCILIATION_STALE_WEBHOOK_SECONDS: '900',
});

const cappedConfig = { ...testConfig, RECONCILIATION_MAX_DISCREPANCIES: 2 };
const shortStaleConfig = { ...testConfig, RECONCILIATION_STALE_RUN_MS: 60_000 };

const prisma = createPrismaClient();
const observerPrisma = createPrismaClient();
const provider = new SandboxMockPaymentProvider({
  webhookSecret: WEBHOOK_SECRET,
  replayWindowSeconds: testConfig.PAYMENT_WEBHOOK_REPLAY_WINDOW_SECONDS,
});
const app = createApp({ prisma, config: testConfig, paymentProvider: provider });
const cappedApp = createApp({ prisma, config: cappedConfig, paymentProvider: provider });
const shortStaleApp = createApp({ prisma, config: shortStaleConfig, paymentProvider: provider });

interface AuthData {
  user: {
    id: string;
    email: string;
    role: 'CUSTOMER' | 'ADMIN' | 'RISK_ANALYST';
    customerId: string | null;
  };
  tokens: { accessToken: string; refreshToken: string };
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
}

interface Fixtures {
  customer: AuthData;
  admin: AuthData;
  risk: AuthData;
  clearingId: string;
  feesId: string;
  walletId: string;
}

interface DiscrepancyResponseItem {
  id: string;
  type: string;
  severity: string;
  paymentId: string | null;
  webhookEventId: string | null;
  accountId: string | null;
  journalId: string | null;
  providerReference: string | null;
  details: string;
  evidence: Record<string, unknown>;
  fingerprint: string;
}

interface ReportView {
  asOf: string;
  reportVersion: string;
  totalPaymentsExamined: number;
  totalWebhookEventsExamined: number;
  totalLedgerJournalsExamined: number;
  matchedRecords: number;
  mismatches: DiscrepancyResponseItem[];
  missingRecords: DiscrepancyResponseItem[];
  duplicateEvents: DiscrepancyResponseItem[];
  processingErrors: DiscrepancyResponseItem[];
  discrepancies: DiscrepancyResponseItem[];
  discrepancyCount: number;
  criticalCount: number;
  warningCount: number;
  infoCount: number;
  truncated: boolean;
  droppedDiscrepancyCount: number;
}

async function resetAllTables(): Promise<void> {
  await assertTestDatabase(prisma);
  await prisma.$executeRawUnsafe(`
    TRUNCATE TABLE
      reconciliation_discrepancies,
      reconciliation_runs,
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

async function registerCustomer(email: string): Promise<AuthData> {
  const response = await request(app)
    .post('/api/v1/auth/register')
    .send({ email, password: 'StrongPassword!123', fullName: 'Reconciliation Test User' })
    .expect(201);
  return (response.body as { data: AuthData }).data;
}

async function registerOperator(email: string, role: 'ADMIN' | 'RISK_ANALYST'): Promise<AuthData> {
  const data = await registerCustomer(email);
  await prisma.authUser.update({ where: { id: data.user.id }, data: { role } });
  return data;
}

async function setupFixtures(): Promise<Fixtures> {
  await prisma.currency.createMany({
    data: [{ code: 'USD', name: 'US Dollar', minorUnits: 2 }],
  });

  const customer = await registerCustomer('customer.recon@fincore.example');
  const admin = await registerOperator('admin.recon@fincore.example', 'ADMIN');
  const risk = await registerOperator('risk.recon@fincore.example', 'RISK_ANALYST');

  const clearing = await prisma.financialAccount.create({
    data: {
      accountNumber: 'SYS-CLEAR-RECON-USD',
      accountType: 'SYSTEM_CLEARING',
      normalBalance: 'DEBIT',
      currencyCode: 'USD',
      allowNegativeBalance: true,
    },
  });
  const fees = await prisma.financialAccount.create({
    data: {
      accountNumber: 'SYS-FEES-RECON-USD',
      accountType: 'SYSTEM_FEES',
      normalBalance: 'CREDIT',
      currencyCode: 'USD',
      allowNegativeBalance: true,
    },
  });
  const wallet = await prisma.financialAccount.create({
    data: {
      accountNumber: 'WAL-CUSTOMER-RECON-USD',
      customerId: customer.user.customerId,
      accountType: 'CUSTOMER_WALLET',
      normalBalance: 'CREDIT',
      currencyCode: 'USD',
    },
  });

  return {
    customer,
    admin,
    risk,
    clearingId: clearing.id,
    feesId: fees.id,
    walletId: wallet.id,
  };
}

async function initiatePayment(
  fixtures: Fixtures,
  idempotencyKey: string,
  overrides: Partial<{
    amountMinor: string;
    description: string;
    simulateFailure: boolean;
  }> = {},
): Promise<PaymentView> {
  const response = await request(app)
    .post('/api/v1/payments')
    .set('Authorization', `Bearer ${fixtures.customer.tokens.accessToken}`)
    .set('Idempotency-Key', idempotencyKey)
    .send({
      accountId: fixtures.walletId,
      amountMinor: '2500',
      currencyCode: 'USD',
      description: 'Sandbox recon deposit',
      ...overrides,
    });
  return (response.body as { data: { payment: PaymentView } }).data.payment;
}

function sendRawWebhook(
  rawBody: string,
  options: { timestamp?: number; signature?: string } = {},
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

async function settlePayment(payment: PaymentView, eventId: string): Promise<void> {
  const rawBody = JSON.stringify({
    eventId,
    eventType: 'payment.succeeded',
    providerReference: payment.providerReference ?? '',
    amountMinor: payment.amountMinor,
    currencyCode: payment.currencyCode,
  });
  await sendRawWebhook(rawBody).expect(200);
}

async function createSucceededPayment(
  fixtures: Fixtures,
  idempotencyKey: string,
  eventId: string,
): Promise<PaymentView> {
  const payment = await initiatePayment(fixtures, idempotencyKey);
  await settlePayment(payment, eventId);
  const settled = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
  return {
    ...payment,
    status: settled.status,
    journalId: settled.journalId,
    providerReference: settled.providerReference,
  };
}

async function insertWebhookEvent(input: {
  externalEventId: string;
  eventType?: string;
  paymentId?: string | null;
  providerReference?: string | null;
  amountMinor?: bigint | null;
  currencyCode?: string | null;
  processingStatus?: 'RECEIVED' | 'PROCESSED' | 'FAILED' | 'IGNORED';
  attemptCount?: number;
  lastError?: string | null;
  processedAt?: Date | null;
  createdAt?: Date;
}): Promise<{ id: string }> {
  const eventType = input.eventType ?? 'payment.succeeded';
  return prisma.webhookEvent.create({
    data: {
      providerName: provider.providerName,
      externalEventId: input.externalEventId,
      eventType,
      paymentId: input.paymentId ?? null,
      providerReference: input.providerReference ?? null,
      amountMinor: input.amountMinor ?? null,
      currencyCode: input.currencyCode ?? null,
      eventTimestamp: new Date(),
      payloadHash: sha256Hex(`${input.externalEventId}:${eventType}`),
      payload: { synthetic: true, eventId: input.externalEventId },
      processingStatus: input.processingStatus ?? 'RECEIVED',
      attemptCount: input.attemptCount ?? 0,
      lastError: input.lastError ?? null,
      processedAt: input.processedAt ?? null,
      ...(input.createdAt !== undefined ? { createdAt: input.createdAt } : {}),
    },
    select: { id: true },
  });
}

async function createReconciliationRun(input: {
  status: 'RUNNING' | 'COMPLETED' | 'FAILED';
  requestedByUserId?: string | null;
  idempotencyKeyHash?: string | null;
  startedAt?: Date;
}): Promise<{ id: string }> {
  const now = new Date();
  return prisma.reconciliationRun.create({
    data: {
      status: input.status,
      trigger: ReconciliationTrigger.MANUAL,
      requestedByUserId: input.requestedByUserId ?? null,
      correlationId: `recon-direct-${sha256Hex(`${input.status}:${now.toISOString()}`).slice(0, 20)}`,
      reportVersion: 'stage-c-v1',
      asOf: now,
      ...(input.startedAt !== undefined ? { startedAt: input.startedAt } : {}),
      ...(input.status !== 'RUNNING' ? { completedAt: now } : {}),
      ...(input.status === 'FAILED' ? { failureReason: 'Direct test failure' } : {}),
      ...(input.idempotencyKeyHash !== undefined
        ? { idempotencyKeyHash: input.idempotencyKeyHash }
        : {}),
    },
    select: { id: true },
  });
}

async function insertDiscrepancy(runId: string, details: string): Promise<{ id: string }> {
  return prisma.reconciliationDiscrepancy.create({
    data: {
      runId,
      type: ReconciliationIssueType.ORPHAN_PROVIDER_EVENT,
      severity: ReconciliationSeverity.CRITICAL,
      providerReference: `DIRECT-${sha256Hex(details).slice(0, 12)}`,
      details,
      evidence: { synthetic: true },
      fingerprint: sha256Hex(`direct-discrepancy:${runId}:${details}`),
    },
    select: { id: true },
  });
}

async function postJournal(
  entries: {
    accountId: string;
    direction: 'DEBIT' | 'CREDIT';
    amountMinor: bigint;
    currencyCode: string;
  }[],
  journalType: 'DEPOSIT' | 'TRANSFER' = 'DEPOSIT',
): Promise<string> {
  const result = await postLedgerJournal(prisma, {
    referenceId: `RECON-JRN-${sha256Hex(JSON.stringify(entries.map((e) => ({ ...e, amountMinor: e.amountMinor.toString() })))).slice(0, 20)}`,
    journalType,
    description: 'Reconciliation test journal',
    correlationId: 'recon-test-journal',
    entries,
  });
  return result.journalId;
}

async function markSucceeded(payment: PaymentView, journalId: string): Promise<void> {
  await prisma.payment.update({
    where: { id: payment.id },
    data: {
      status: 'SUCCEEDED',
      journalId,
      succeededAt: new Date(),
    },
  });
}

async function runReconciliation(
  auth: AuthData,
  idempotencyKey?: string,
  targetApp: typeof app = app,
): Promise<{
  runId: string;
  run: { id: string; status: string; discrepancyCount: number; truncated: boolean };
  report: ReportView;
  replayed: boolean;
}> {
  const req = request(targetApp)
    .post('/api/v1/admin/reconciliation/run')
    .set('Authorization', `Bearer ${auth.tokens.accessToken}`);
  if (idempotencyKey !== undefined) {
    req.set('Idempotency-Key', idempotencyKey);
  }
  const response = await req.expect(200);
  return (
    response.body as {
      data: {
        runId: string;
        run: { id: string; status: string; discrepancyCount: number; truncated: boolean };
        report: ReportView;
        replayed: boolean;
      };
    }
  ).data;
}

function findType(report: ReportView, type: ReconciliationIssueType): DiscrepancyResponseItem[] {
  return report.discrepancies.filter((item) => item.type === type);
}

describe('FinCore Milestone 4 Stage C (C1) — durable reconciliation', () => {
  beforeAll(async () => {
    await prisma.$connect();
    await observerPrisma.$connect();
  });

  afterAll(async () => {
    await observerPrisma.$disconnect();
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    await resetAllTables();
  });

  describe('A. Authorization and clean reconciliation', () => {
    it('enforces ADMIN/RISK_ANALYST authorization on all reconciliation endpoints', async () => {
      const fixtures = await setupFixtures();

      await request(app).get('/api/v1/admin/reconciliation').expect(401);

      await request(app)
        .get('/api/v1/admin/reconciliation')
        .set('Authorization', `Bearer ${fixtures.customer.tokens.accessToken}`)
        .expect(403);

      await request(app)
        .get('/api/v1/admin/reconciliation')
        .set('Authorization', `Bearer ${fixtures.risk.tokens.accessToken}`)
        .expect(200);

      const result = await runReconciliation(fixtures.admin);
      expect(result.run.status).toBe('COMPLETED');

      await request(app)
        .get(`/api/v1/admin/reconciliation/runs/${result.runId}`)
        .set('Authorization', `Bearer ${fixtures.customer.tokens.accessToken}`)
        .expect(403);
    });

    it('returns a clean persisted report for a fully settled sandbox payment', async () => {
      const fixtures = await setupFixtures();
      await createSucceededPayment(fixtures, 'clean-payment-1', 'evt-clean-1');

      const result = await runReconciliation(fixtures.admin);
      expect(result.run.status).toBe('COMPLETED');
      expect(result.report.reportVersion).toBe('stage-c-v1');
      expect(result.report.totalPaymentsExamined).toBe(1);
      expect(result.report.totalWebhookEventsExamined).toBe(1);
      expect(result.report.totalLedgerJournalsExamined).toBe(1);
      expect(result.report.matchedRecords).toBe(1);
      expect(result.report.discrepancyCount).toBe(0);
      expect(result.report.truncated).toBe(false);
      expect(new Date(result.report.asOf).getTime()).toBeGreaterThan(0);

      const persisted = await prisma.reconciliationRun.findUniqueOrThrow({
        where: { id: result.runId },
      });
      expect(persisted.status).toBe('COMPLETED');
      expect(persisted.totalPaymentsExamined).toBe(1);
      expect(persisted.matchedRecords).toBe(1);
      expect(persisted.completedAt).not.toBeNull();
    });
  });

  describe('B. Payment, webhook and ledger discrepancy classification', () => {
    it('detects an orphan successful webhook event', async () => {
      const fixtures = await setupFixtures();
      await insertWebhookEvent({
        externalEventId: 'evt-orphan-1',
        providerReference: 'SBX-ORPHAN-1',
        amountMinor: 2500n,
        currencyCode: 'USD',
      });

      const result = await runReconciliation(fixtures.admin);
      const findings = findType(result.report, ReconciliationIssueType.ORPHAN_PROVIDER_EVENT);
      expect(findings).toHaveLength(1);
      expect(findings[0]?.severity).toBe(ReconciliationSeverity.CRITICAL);
      expect(findings[0]?.providerReference).toBe('SBX-ORPHAN-1');
    });

    it('detects duplicate successful webhook events', async () => {
      const fixtures = await setupFixtures();
      const payment = await initiatePayment(fixtures, 'duplicate-1');
      await insertWebhookEvent({
        externalEventId: 'evt-dup-1',
        providerReference: payment.providerReference,
        amountMinor: 2500n,
        currencyCode: 'USD',
      });
      await insertWebhookEvent({
        externalEventId: 'evt-dup-2',
        providerReference: payment.providerReference,
        amountMinor: 2500n,
        currencyCode: 'USD',
      });

      const result = await runReconciliation(fixtures.admin);
      const findings = findType(
        result.report,
        ReconciliationIssueType.DUPLICATE_PROVIDER_REFERENCE,
      );
      expect(findings).toHaveLength(1);
      expect(findings[0]?.providerReference).toBe(payment.providerReference);
      expect(findings[0]?.details).toContain('Multiple payment.succeeded webhook events');
    });

    it('detects a failed payment and a failed webhook event', async () => {
      const fixtures = await setupFixtures();
      await initiatePayment(fixtures, 'failed-payment-1', { simulateFailure: true });
      await insertWebhookEvent({
        externalEventId: 'evt-failed-1',
        eventType: 'payment.failed',
        providerReference: 'SBX-FAILED-1',
        processingStatus: 'FAILED',
        attemptCount: 2,
        lastError: 'Simulated transient failure',
      });

      const result = await runReconciliation(fixtures.admin);
      const findings = findType(
        result.report,
        ReconciliationIssueType.FAILED_OR_INCOMPLETE_PROCESSING,
      );
      expect(findings.length).toBeGreaterThanOrEqual(2);
      expect(findings.some((item) => item.paymentId !== null)).toBe(true);
      expect(findings.some((item) => item.webhookEventId !== null)).toBe(true);
      expect(findings.every((item) => item.severity === ReconciliationSeverity.WARNING)).toBe(true);
    });

    it('detects a stale RECEIVED webhook event', async () => {
      const fixtures = await setupFixtures();
      await insertWebhookEvent({
        externalEventId: 'evt-stale-1',
        eventType: 'payment.failed',
        providerReference: 'SBX-STALE-1',
        processingStatus: 'RECEIVED',
        createdAt: new Date(Date.now() - 3_600_000),
      });

      const result = await runReconciliation(fixtures.admin);
      const findings = findType(result.report, ReconciliationIssueType.STALE_WEBHOOK);
      expect(findings).toHaveLength(1);
      expect(findings[0]?.severity).toBe(ReconciliationSeverity.WARNING);
    });

    it('detects payment/webhook amount and currency mismatches', async () => {
      const fixtures = await setupFixtures();
      const amountPayment = await initiatePayment(fixtures, 'mismatch-amount-1');
      await insertWebhookEvent({
        externalEventId: 'evt-mismatch-amount-1',
        paymentId: amountPayment.id,
        providerReference: amountPayment.providerReference,
        amountMinor: 9999n,
        currencyCode: 'USD',
      });

      const currencyPayment = await initiatePayment(fixtures, 'mismatch-currency-1');
      await insertWebhookEvent({
        externalEventId: 'evt-mismatch-currency-1',
        paymentId: currencyPayment.id,
        providerReference: currencyPayment.providerReference,
        amountMinor: 2500n,
        currencyCode: 'JPY',
      });

      const result = await runReconciliation(fixtures.admin);
      const amountFindings = findType(result.report, ReconciliationIssueType.AMOUNT_MISMATCH);
      const currencyFindings = findType(result.report, ReconciliationIssueType.CURRENCY_MISMATCH);
      expect(amountFindings).toHaveLength(1);
      expect(currencyFindings).toHaveLength(1);
      expect(amountFindings[0]?.severity).toBe(ReconciliationSeverity.CRITICAL);
      expect(currencyFindings[0]?.severity).toBe(ReconciliationSeverity.CRITICAL);
    });

    it('detects a webhook/payment identity-link mismatch', async () => {
      const fixtures = await setupFixtures();
      const paymentA = await initiatePayment(fixtures, 'link-a-payment');
      const paymentB = await initiatePayment(fixtures, 'link-b-payment');

      await insertWebhookEvent({
        externalEventId: 'evt-link-mismatch-1',
        paymentId: paymentB.id,
        providerReference: paymentA.providerReference,
        amountMinor: 2500n,
        currencyCode: 'USD',
      });

      const result = await runReconciliation(fixtures.admin);
      const findings = findType(
        result.report,
        ReconciliationIssueType.WEBHOOK_PAYMENT_LINK_MISMATCH,
      );
      expect(findings).toHaveLength(1);
      expect(findings[0]?.paymentId).toBe(paymentA.id);
      expect(findings[0]?.severity).toBe(ReconciliationSeverity.CRITICAL);
    });

    it('detects unexpected journal type and shape for a succeeded payment', async () => {
      const fixtures = await setupFixtures();
      const payment = await initiatePayment(fixtures, 'journal-shape-1');
      const journalId = await postJournal(
        [
          {
            accountId: fixtures.clearingId,
            direction: 'DEBIT',
            amountMinor: 2500n,
            currencyCode: 'USD',
          },
          {
            accountId: fixtures.walletId,
            direction: 'CREDIT',
            amountMinor: 2500n,
            currencyCode: 'USD',
          },
        ],
        'TRANSFER',
      );
      await markSucceeded(payment, journalId);

      const result = await runReconciliation(fixtures.admin);
      const findings = findType(result.report, ReconciliationIssueType.JOURNAL_SHAPE_MISMATCH);
      expect(findings.some((item) => item.journalId === journalId)).toBe(true);
    });

    it('detects a missing wallet credit and a missing clearing-account debit', async () => {
      const fixtures = await setupFixtures();

      const missingCreditPayment = await initiatePayment(fixtures, 'journal-missing-credit-1');
      const missingCreditJournal = await postJournal([
        {
          accountId: fixtures.clearingId,
          direction: 'DEBIT',
          amountMinor: 2500n,
          currencyCode: 'USD',
        },
        {
          accountId: fixtures.feesId,
          direction: 'CREDIT',
          amountMinor: 2500n,
          currencyCode: 'USD',
        },
      ]);
      await markSucceeded(missingCreditPayment, missingCreditJournal);

      const missingDebitPayment = await initiatePayment(fixtures, 'journal-missing-debit-1');
      const missingDebitJournal = await postJournal([
        {
          accountId: fixtures.feesId,
          direction: 'DEBIT',
          amountMinor: 2500n,
          currencyCode: 'USD',
        },
        {
          accountId: fixtures.walletId,
          direction: 'CREDIT',
          amountMinor: 2500n,
          currencyCode: 'USD',
        },
      ]);
      await markSucceeded(missingDebitPayment, missingDebitJournal);

      const result = await runReconciliation(fixtures.admin);
      const findings = findType(result.report, ReconciliationIssueType.MISSING_LEDGER_POSTING);
      expect(findings.some((item) => item.journalId === missingCreditJournal)).toBe(true);
      expect(findings.some((item) => item.journalId === missingDebitJournal)).toBe(true);
    });

    it('classifies an unbalanced posted journal without fabricating an impossible row', () => {
      const unbalanced = evaluateJournalIntegrity([
        {
          accountId: 'account-a',
          direction: 'DEBIT',
          amountMinor: 1000n,
          currencyCode: 'USD',
        },
        {
          accountId: 'account-b',
          direction: 'CREDIT',
          amountMinor: 999n,
          currencyCode: 'USD',
        },
      ]);
      expect(unbalanced.entryCount).toBe(2);
      expect(unbalanced.unbalancedCurrencies).toEqual([
        { currencyCode: 'USD', debitTotalMinor: '1000', creditTotalMinor: '999' },
      ]);

      const balanced = evaluateJournalIntegrity([
        {
          accountId: 'account-a',
          direction: 'DEBIT',
          amountMinor: 1000n,
          currencyCode: 'USD',
        },
        {
          accountId: 'account-b',
          direction: 'CREDIT',
          amountMinor: 1000n,
          currencyCode: 'USD',
        },
      ]);
      expect(balanced.unbalancedCurrencies).toHaveLength(0);
    });
  });

  describe('C. Persisted run lifecycle, audit and immutability', () => {
    it('retrieves persisted runs and their discrepancies', async () => {
      const fixtures = await setupFixtures();
      await insertWebhookEvent({
        externalEventId: 'evt-persist-1',
        providerReference: 'SBX-PERSIST-1',
        amountMinor: 2500n,
        currencyCode: 'USD',
      });

      const result = await runReconciliation(fixtures.admin);
      expect(result.report.discrepancyCount).toBeGreaterThan(0);

      const list = await request(app)
        .get('/api/v1/admin/reconciliation/runs?page=1&limit=10')
        .set('Authorization', `Bearer ${fixtures.risk.tokens.accessToken}`)
        .expect(200);
      const listBody = list.body as {
        data: { items: { id: string }[] };
        pagination: { total: number };
      };
      expect(listBody.data.items.some((item) => item.id === result.runId)).toBe(true);
      expect(listBody.pagination.total).toBe(1);

      const detail = await request(app)
        .get(`/api/v1/admin/reconciliation/runs/${result.runId}`)
        .set('Authorization', `Bearer ${fixtures.risk.tokens.accessToken}`)
        .expect(200);
      const detailBody = detail.body as {
        data: { run: { id: string }; report: ReportView };
      };
      expect(detailBody.data.run.id).toBe(result.runId);
      expect(detailBody.data.report.discrepancies.length).toBe(result.report.discrepancies.length);

      const discrepancies = await request(app)
        .get(`/api/v1/admin/reconciliation/runs/${result.runId}/discrepancies?limit=100`)
        .set('Authorization', `Bearer ${fixtures.risk.tokens.accessToken}`)
        .expect(200);
      const discrepanciesBody = discrepancies.body as { data: { items: unknown[] } };
      expect(discrepanciesBody.data.items.length).toBe(result.report.discrepancyCount);
    });

    it('writes one completed audit event bound to the stable run id', async () => {
      const fixtures = await setupFixtures();
      const result = await runReconciliation(fixtures.admin);

      const audits = await prisma.auditEvent.findMany({
        where: { action: 'RECONCILIATION_RUN_COMPLETED', resourceId: result.runId },
      });
      expect(audits).toHaveLength(1);
      expect(audits[0]?.resourceType).toBe('RECONCILIATION_RUN');
      expect(audits[0]?.actorId).toBe(fixtures.admin.user.id);
      const metadata = audits[0]?.metadata as Record<string, unknown>;
      expect(metadata.runId).toBe(result.runId);
      expect(metadata.reportVersion).toBe('stage-c-v1');
    });

    it('records a FAILED run with sanitized audit evidence when computation fails', async () => {
      const fixtures = await setupFixtures();
      const correlationId = 'recon-forced-failure-1';

      await expect(
        runAndPersistReconciliation(prisma, {
          trigger: ReconciliationTrigger.MANUAL,
          requestedByUserId: fixtures.admin.user.id,
          correlationId,
          options: {
            snapshotHook: () => {
              throw new Error('forced failure with sensitive detail');
            },
          },
        }),
      ).rejects.toThrow('forced failure');

      const run = await prisma.reconciliationRun.findFirstOrThrow({
        where: { correlationId },
      });
      expect(run.status).toBe('FAILED');
      expect(run.completedAt).not.toBeNull();
      expect(run.failureReason).not.toContain('sensitive detail');
      expect(run.failureReason).toContain('Reconciliation computation failed');

      const audits = await prisma.auditEvent.findMany({
        where: { action: 'RECONCILIATION_RUN_FAILED', resourceId: run.id },
      });
      expect(audits).toHaveLength(1);
      expect(audits[0]?.actorId).toBe(fixtures.admin.user.id);
    });

    it('rejects mutation or deletion of completed runs and discrepancy snapshots', async () => {
      const fixtures = await setupFixtures();
      await insertWebhookEvent({
        externalEventId: 'evt-immutable-1',
        providerReference: 'SBX-IMMUTABLE-1',
        amountMinor: 2500n,
        currencyCode: 'USD',
      });
      const result = await runReconciliation(fixtures.admin);

      await expect(
        prisma.reconciliationRun.update({
          where: { id: result.runId },
          data: { failureReason: 'tampered' },
        }),
      ).rejects.toThrow();

      await expect(
        prisma.reconciliationRun.delete({ where: { id: result.runId } }),
      ).rejects.toThrow();

      const discrepancy = await prisma.reconciliationDiscrepancy.findFirstOrThrow({
        where: { runId: result.runId },
      });
      await expect(
        prisma.reconciliationDiscrepancy.update({
          where: { id: discrepancy.id },
          data: { details: 'tampered' },
        }),
      ).rejects.toThrow();
      await expect(
        prisma.reconciliationDiscrepancy.delete({ where: { id: discrepancy.id } }),
      ).rejects.toThrow();
    });
  });

  describe('D. Pagination, filters, truncation and snapshot consistency', () => {
    it('paginates and filters persisted discrepancies', async () => {
      const fixtures = await setupFixtures();
      const payment = await initiatePayment(fixtures, 'filter-payment-1');
      await insertWebhookEvent({
        externalEventId: 'evt-filter-orphan-1',
        providerReference: 'SBX-FILTER-ORPHAN-1',
        amountMinor: 2500n,
        currencyCode: 'USD',
      });
      await insertWebhookEvent({
        externalEventId: 'evt-filter-orphan-2',
        providerReference: 'SBX-FILTER-ORPHAN-2',
        amountMinor: 2500n,
        currencyCode: 'USD',
      });
      await insertWebhookEvent({
        externalEventId: 'evt-filter-amount-1',
        paymentId: payment.id,
        providerReference: payment.providerReference,
        amountMinor: 9999n,
        currencyCode: 'USD',
      });

      const result = await runReconciliation(fixtures.admin);
      expect(result.report.discrepancyCount).toBeGreaterThanOrEqual(3);

      const firstPage = await request(app)
        .get(`/api/v1/admin/reconciliation/runs/${result.runId}/discrepancies?page=1&limit=2`)
        .set('Authorization', `Bearer ${fixtures.risk.tokens.accessToken}`)
        .expect(200);
      const firstBody = firstPage.body as {
        data: { items: DiscrepancyResponseItem[] };
        pagination: { page: number; limit: number; total: number; totalPages: number };
      };
      expect(firstBody.data.items).toHaveLength(2);
      expect(firstBody.pagination.total).toBe(result.report.discrepancyCount);
      expect(firstBody.pagination.totalPages).toBe(Math.ceil(result.report.discrepancyCount / 2));

      const orphanFilter = await request(app)
        .get(
          `/api/v1/admin/reconciliation/runs/${result.runId}/discrepancies?type=ORPHAN_PROVIDER_EVENT&limit=100`,
        )
        .set('Authorization', `Bearer ${fixtures.risk.tokens.accessToken}`)
        .expect(200);
      const orphanBody = orphanFilter.body as {
        data: { items: DiscrepancyResponseItem[] };
        pagination: { total: number };
      };
      expect(orphanBody.pagination.total).toBe(2);
      expect(
        orphanBody.data.items.every(
          (item) => item.type === ReconciliationIssueType.ORPHAN_PROVIDER_EVENT,
        ),
      ).toBe(true);

      const paymentFilter = await request(app)
        .get(
          `/api/v1/admin/reconciliation/runs/${result.runId}/discrepancies?paymentId=${payment.id}&limit=100`,
        )
        .set('Authorization', `Bearer ${fixtures.risk.tokens.accessToken}`)
        .expect(200);
      const paymentBody = paymentFilter.body as {
        data: { items: DiscrepancyResponseItem[] };
        pagination: { total: number };
      };
      expect(paymentBody.pagination.total).toBe(1);
      expect(paymentBody.data.items[0]?.type).toBe(ReconciliationIssueType.AMOUNT_MISMATCH);

      const referenceFilter = await request(app)
        .get(
          `/api/v1/admin/reconciliation/runs/${result.runId}/discrepancies?providerReference=SBX-FILTER-ORPHAN-2&limit=100`,
        )
        .set('Authorization', `Bearer ${fixtures.risk.tokens.accessToken}`)
        .expect(200);
      const referenceBody = referenceFilter.body as { pagination: { total: number } };
      expect(referenceBody.pagination.total).toBe(1);

      const severityFilter = await request(app)
        .get(
          `/api/v1/admin/reconciliation/runs/${result.runId}/discrepancies?severity=CRITICAL&limit=100`,
        )
        .set('Authorization', `Bearer ${fixtures.risk.tokens.accessToken}`)
        .expect(200);
      const severityBody = severityFilter.body as {
        data: { items: DiscrepancyResponseItem[] };
      };
      expect(
        severityBody.data.items.every((item) => item.severity === ReconciliationSeverity.CRITICAL),
      ).toBe(true);
    });

    it('validates pagination limits and filters', async () => {
      const fixtures = await setupFixtures();
      const result = await runReconciliation(fixtures.admin);

      await request(app)
        .get('/api/v1/admin/reconciliation/runs?limit=101')
        .set('Authorization', `Bearer ${fixtures.admin.tokens.accessToken}`)
        .expect(400);

      await request(app)
        .get(`/api/v1/admin/reconciliation/runs/${result.runId}/discrepancies?type=NOT_A_TYPE`)
        .set('Authorization', `Bearer ${fixtures.admin.tokens.accessToken}`)
        .expect(400);

      await request(app)
        .get('/api/v1/admin/reconciliation/runs/not-a-uuid')
        .set('Authorization', `Bearer ${fixtures.admin.tokens.accessToken}`)
        .expect(400);
    });

    it('applies the maximum discrepancy cap and records truncation accurately', async () => {
      const fixtures = await setupFixtures();
      for (let index = 0; index < 3; index += 1) {
        await insertWebhookEvent({
          externalEventId: `evt-cap-${String(index)}`,
          providerReference: `SBX-CAP-${String(index)}`,
          amountMinor: 2500n,
          currencyCode: 'USD',
        });
      }

      const result = await runReconciliation(fixtures.admin, 'cap-run-1', cappedApp);
      expect(result.report.truncated).toBe(true);
      expect(result.report.discrepancyCount).toBe(2);
      expect(result.report.droppedDiscrepancyCount).toBeGreaterThanOrEqual(1);

      const run = await prisma.reconciliationRun.findUniqueOrThrow({
        where: { id: result.runId },
      });
      expect(run.truncated).toBe(true);
      expect(run.droppedDiscrepancyCount).toBeGreaterThanOrEqual(1);
      expect(run.discrepancyCount).toBe(2);
    });

    it('uses one repeatable-read snapshot and excludes rows committed afterwards', async () => {
      const fixtures = await setupFixtures();
      const insertedId = 'evt-after-snapshot-1';

      const snapshot = await collectReconciliationSnapshot(prisma, {
        snapshotHook: async () => {
          await observerPrisma.webhookEvent.create({
            data: {
              providerName: provider.providerName,
              externalEventId: insertedId,
              eventType: 'payment.failed',
              providerReference: 'SBX-AFTER-SNAPSHOT',
              amountMinor: 2500n,
              currencyCode: 'USD',
              eventTimestamp: new Date(),
              payloadHash: sha256Hex(insertedId),
              payload: { synthetic: true },
              processingStatus: 'RECEIVED',
              attemptCount: 0,
            },
          });
        },
      });

      expect(snapshot.totalWebhookEventsExamined).toBe(0);
      const persisted = await observerPrisma.webhookEvent.findUniqueOrThrow({
        where: {
          providerName_externalEventId: {
            providerName: provider.providerName,
            externalEventId: insertedId,
          },
        },
      });
      expect(persisted.id).toBeTruthy();

      const second = await collectReconciliationSnapshot(prisma);
      expect(second.totalWebhookEventsExamined).toBe(1);
      expect(second.asOf.getTime()).toBeGreaterThan(snapshot.asOf.getTime());
      expect(fixtures).toBeDefined();
    });
  });

  describe('E. Idempotency and financial safety', () => {
    it('replays an identical manual run request without duplicating the run', async () => {
      const fixtures = await setupFixtures();

      const first = await runReconciliation(fixtures.admin, 'idempotent-run-1');
      const second = await runReconciliation(fixtures.admin, 'idempotent-run-1');

      expect(second.runId).toBe(first.runId);
      expect(second.replayed).toBe(true);
      expect(second.report.asOf).toBe(first.report.asOf);

      const runs = await prisma.reconciliationRun.count();
      expect(runs).toBe(1);

      const third = await runReconciliation(fixtures.admin, 'idempotent-run-2');
      expect(third.runId).not.toBe(first.runId);
      expect(await prisma.reconciliationRun.count()).toBe(2);
    });

    it('never mutates payments, webhooks, journals, entries, or balances', async () => {
      const fixtures = await setupFixtures();
      await createSucceededPayment(fixtures, 'no-mutation-1', 'evt-no-mutation-1');

      const balancesBefore = await getAccountBalances(prisma, fixtures.walletId);
      const clearingBefore = await getAccountBalances(prisma, fixtures.clearingId);
      const countsBefore = {
        payments: await prisma.payment.count(),
        webhooks: await prisma.webhookEvent.count(),
        journals: await prisma.ledgerJournal.count(),
        entries: await prisma.ledgerEntry.count(),
        audits: await prisma.auditEvent.count(),
      };

      await runReconciliation(fixtures.admin);

      expect(await getAccountBalances(prisma, fixtures.walletId)).toEqual(balancesBefore);
      expect(await getAccountBalances(prisma, fixtures.clearingId)).toEqual(clearingBefore);
      expect(await prisma.payment.count()).toBe(countsBefore.payments);
      expect(await prisma.webhookEvent.count()).toBe(countsBefore.webhooks);
      expect(await prisma.ledgerJournal.count()).toBe(countsBefore.journals);
      expect(await prisma.ledgerEntry.count()).toBe(countsBefore.entries);

      const auditsAfter = await prisma.auditEvent.count();
      expect(auditsAfter).toBeGreaterThan(countsBefore.audits);
      const newAudits = await prisma.auditEvent.findMany({
        where: { action: 'RECONCILIATION_RUN_COMPLETED' },
      });
      expect(newAudits).toHaveLength(1);
    });
  });

  describe('F. C1 remediation: append guard, bounded collector and stale recovery', () => {
    it('allows inserting a discrepancy into a RUNNING run', async () => {
      const run = await createReconciliationRun({ status: 'RUNNING' });
      const inserted = await insertDiscrepancy(run.id, 'running finding');

      const persisted = await prisma.reconciliationDiscrepancy.findUniqueOrThrow({
        where: { id: inserted.id },
      });
      expect(persisted.runId).toBe(run.id);
    });

    it('rejects inserting a discrepancy into a COMPLETED run', async () => {
      const run = await createReconciliationRun({ status: 'COMPLETED' });

      await expect(insertDiscrepancy(run.id, 'completed finding')).rejects.toThrow(
        /Cannot append discrepancy/,
      );
      expect(await prisma.reconciliationDiscrepancy.count({ where: { runId: run.id } })).toBe(0);
    });

    it('rejects inserting a discrepancy into a FAILED run', async () => {
      const run = await createReconciliationRun({ status: 'FAILED' });

      await expect(insertDiscrepancy(run.id, 'failed finding')).rejects.toThrow(
        /Cannot append discrepancy/,
      );
      expect(await prisma.reconciliationDiscrepancy.count({ where: { runId: run.id } })).toBe(0);
    });

    it('still persists findings and completes a run through the normal flow', async () => {
      const fixtures = await setupFixtures();
      await insertWebhookEvent({
        externalEventId: 'evt-insert-guard-clean-1',
        providerReference: 'SBX-INSERT-GUARD-1',
        amountMinor: 2500n,
        currencyCode: 'USD',
      });

      const result = await runReconciliation(fixtures.admin);
      expect(result.run.status).toBe('COMPLETED');
      expect(result.report.discrepancyCount).toBe(1);

      const persisted = await prisma.reconciliationRun.findUniqueOrThrow({
        where: { id: result.runId },
      });
      expect(persisted.status).toBe('COMPLETED');
      expect(persisted.completedAt).not.toBeNull();
      expect(await prisma.reconciliationDiscrepancy.count({ where: { runId: result.runId } })).toBe(
        1,
      );
    });

    it('serializes concurrent completion and insertion, rejecting the late insert', async () => {
      const run = await createReconciliationRun({ status: 'RUNNING' });
      let releaseCompletion!: () => void;
      const completionGate = new Promise<void>((resolve) => {
        releaseCompletion = resolve;
      });
      let signalLocked!: () => void;
      const completionLocked = new Promise<void>((resolve) => {
        signalLocked = resolve;
      });

      const completion = observerPrisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`
            SELECT "id"
            FROM "reconciliation_runs"
            WHERE "id" = ${run.id}::uuid
            FOR UPDATE
          `;
          await tx.$executeRaw`
            UPDATE "reconciliation_runs"
            SET "status" = 'COMPLETED', "completed_at" = CURRENT_TIMESTAMP
            WHERE "id" = ${run.id}::uuid
          `;
          signalLocked();
          await completionGate;
        },
        { timeout: 20_000 },
      );

      await completionLocked;

      const insert = insertDiscrepancy(run.id, 'late concurrent finding');
      let insertSettled = false;
      void insert.then(
        () => {
          insertSettled = true;
        },
        () => {
          insertSettled = true;
        },
      );

      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(insertSettled).toBe(false);

      releaseCompletion();
      await completion;
      await expect(insert).rejects.toThrow(/Cannot append discrepancy/);

      const persisted = await prisma.reconciliationRun.findUniqueOrThrow({
        where: { id: run.id },
      });
      expect(persisted.status).toBe('COMPLETED');
      expect(await prisma.reconciliationDiscrepancy.count({ where: { runId: run.id } })).toBe(0);
    });

    it('deduplicates identical findings before the cap is reached', () => {
      const collector = new DiscrepancyCollector(3);
      const input = {
        type: ReconciliationIssueType.ORPHAN_PROVIDER_EVENT,
        severity: ReconciliationSeverity.CRITICAL,
        paymentId: '00000000-0000-4000-8000-000000000001',
        details: 'duplicate retained finding',
      };

      collector.add(input);
      collector.add(input);

      expect(collector.findings).toHaveLength(1);
      expect(collector.totalFindings).toBe(1);
      expect(collector.droppedCount).toBe(0);
    });

    it('deduplicates repeated dropped findings after the cap without inflating the count', () => {
      const collector = new DiscrepancyCollector(1);
      collector.add({
        type: ReconciliationIssueType.ORPHAN_PROVIDER_EVENT,
        severity: ReconciliationSeverity.CRITICAL,
        paymentId: '00000000-0000-4000-8000-000000000002',
        details: 'retained finding',
      });

      const dropped = {
        type: ReconciliationIssueType.STALE_WEBHOOK,
        severity: ReconciliationSeverity.WARNING,
        paymentId: '00000000-0000-4000-8000-000000000003',
        details: 'dropped finding',
      };
      collector.add(dropped);
      collector.add(dropped);

      expect(collector.findings).toHaveLength(1);
      expect(collector.totalFindings).toBe(2);
      expect(collector.droppedCount).toBe(1);

      collector.add({
        type: ReconciliationIssueType.STALE_WEBHOOK,
        severity: ReconciliationSeverity.WARNING,
        paymentId: '00000000-0000-4000-8000-000000000004',
        details: 'second distinct dropped finding',
      });
      expect(collector.totalFindings).toBe(3);
      expect(collector.droppedCount).toBe(2);

      // Re-adding an already retained fingerprint must never count as dropped.
      collector.add({
        type: ReconciliationIssueType.ORPHAN_PROVIDER_EVENT,
        severity: ReconciliationSeverity.CRITICAL,
        paymentId: '00000000-0000-4000-8000-000000000002',
        details: 'retained finding',
      });
      expect(collector.totalFindings).toBe(3);
      expect(collector.droppedCount).toBe(2);
    });

    it('recovers a stale RUNNING run before replaying its idempotency key', async () => {
      const fixtures = await setupFixtures();
      const idempotencyKey = 'stale-idempotent-run-1';
      const idempotencyKeyHash = sha256Hex(
        ['reconciliation-run', fixtures.admin.user.id, idempotencyKey].join(':'),
      );
      const staleRun = await createReconciliationRun({
        status: 'RUNNING',
        requestedByUserId: fixtures.admin.user.id,
        idempotencyKeyHash,
        startedAt: new Date(Date.now() - 10 * 60 * 1000),
      });

      const expectFailedRunRejected = async (): Promise<void> => {
        const response = await request(shortStaleApp)
          .post('/api/v1/admin/reconciliation/run')
          .set('Authorization', `Bearer ${fixtures.admin.tokens.accessToken}`)
          .set('Idempotency-Key', idempotencyKey)
          .expect(409);
        const body = response.body as {
          data?: unknown;
          error: { code: string; details: { runId: string } };
        };
        expect(body.error.code).toBe('RECONCILIATION_RUN_FAILED');
        expect(body.error.details.runId).toBe(staleRun.id);
        // A failed run must never be presented as a report with zero discrepancies.
        expect(body.data).toBeUndefined();
      };

      await expectFailedRunRejected();

      const recovered = await prisma.reconciliationRun.findUniqueOrThrow({
        where: { id: staleRun.id },
      });
      expect(recovered.status).toBe('FAILED');
      expect(recovered.completedAt).not.toBeNull();
      expect(recovered.failureReason).toContain('stale');
      expect(await prisma.reconciliationRun.count()).toBe(1);

      const recoveryAudits = await prisma.auditEvent.findMany({
        where: { action: 'RECONCILIATION_RUN_RECOVERED', resourceId: staleRun.id },
      });
      expect(recoveryAudits).toHaveLength(1);

      await expectFailedRunRejected();
      expect(await prisma.reconciliationRun.count()).toBe(1);
    });

    it('still returns 409 for a genuinely active RUNNING run using the same key', async () => {
      const fixtures = await setupFixtures();
      const idempotencyKey = 'active-idempotent-run-1';
      const idempotencyKeyHash = sha256Hex(
        ['reconciliation-run', fixtures.admin.user.id, idempotencyKey].join(':'),
      );
      const activeRun = await createReconciliationRun({
        status: 'RUNNING',
        requestedByUserId: fixtures.admin.user.id,
        idempotencyKeyHash,
      });

      await request(shortStaleApp)
        .post('/api/v1/admin/reconciliation/run')
        .set('Authorization', `Bearer ${fixtures.admin.tokens.accessToken}`)
        .set('Idempotency-Key', idempotencyKey)
        .expect(409);

      const unchanged = await prisma.reconciliationRun.findUniqueOrThrow({
        where: { id: activeRun.id },
      });
      expect(unchanged.status).toBe('RUNNING');
      expect(await prisma.reconciliationRun.count()).toBe(1);
    });
  });
});
