import { type NotificationEventType } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createPrismaClient } from '../src/db/client.js';
import { getAccountBalances } from '../src/db/ledger.js';
import {
  MockNotificationAdapter,
  type NotificationAdapter,
  type NotificationDeliveryResult,
} from '../src/notifications/notification.adapter.js';
import { enqueueNotificationInTx } from '../src/notifications/notification.service.js';
import { NotificationWorker } from '../src/notifications/notification.worker.js';
import { SandboxMockPaymentProvider } from '../src/payments/provider.interface.js';
import {
  initiatePayment,
  processVerifiedWebhookEvent,
  type WebhookPayload,
} from '../src/services/payment.service.js';
import { assertTestDatabase, requireTestDatabaseUrl } from './helpers/test-database.js';

const WEBHOOK_SECRET = 'test_webhook_signing_secret_at_least_32_chars_0001';

requireTestDatabaseUrl();
const prisma = createPrismaClient();

interface DeliveryCall {
  recipientAccountId: string;
  resourceId: string;
  eventType: NotificationEventType;
}

class RecordingAdapter implements NotificationAdapter {
  public readonly mode = 'MOCK';
  public readonly calls: DeliveryCall[] = [];
  private readonly outcomes: NotificationDeliveryResult[];

  public constructor(outcomes: NotificationDeliveryResult[] = []) {
    this.outcomes = [...outcomes];
  }

  public send(
    params: Parameters<NotificationAdapter['send']>[0],
  ): Promise<NotificationDeliveryResult> {
    this.calls.push({
      recipientAccountId: params.recipientAccountId,
      resourceId: params.resourceId,
      eventType: params.eventType,
    });
    const outcome = this.outcomes.shift();
    return Promise.resolve(outcome ?? { delivered: true, mode: 'MOCK' });
  }
}

class DeferredAdapter implements NotificationAdapter {
  public readonly mode = 'MOCK';
  public calls = 0;
  private resolveDelivery: ((result: NotificationDeliveryResult) => void) | null = null;

  public send(
    _params: Parameters<NotificationAdapter['send']>[0],
  ): Promise<NotificationDeliveryResult> {
    this.calls += 1;
    return new Promise<NotificationDeliveryResult>((resolve) => {
      this.resolveDelivery = resolve;
    });
  }

  public complete(): void {
    this.resolveDelivery?.({ delivered: true, mode: 'MOCK' });
  }
}

async function resetAllTables(): Promise<void> {
  await assertTestDatabase(prisma);
  await prisma.$executeRawUnsafe(`
    TRUNCATE TABLE
      notification_outbox,
      webhook_events,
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

interface Fixtures {
  customerId: string;
  userId: string;
  userEmail: string;
  userRole: 'CUSTOMER';
  clearingId: string;
  walletId: string;
}

async function setupFixtures(suffix = '01'): Promise<Fixtures> {
  await prisma.currency.upsert({
    where: { code: 'USD' },
    update: {},
    create: { code: 'USD', name: 'US Dollar', minorUnits: 2 },
  });

  const customer = await prisma.customer.create({
    data: {
      externalReference: `CUST-NOTIFY-${suffix}`,
      fullName: `Notification Customer ${suffix}`,
      email: `notify.${suffix}@fincore.example`,
    },
  });
  const user = await prisma.authUser.create({
    data: {
      email: `notify.user.${suffix}@fincore.example`,
      passwordHash: 'synthetic-test-password-hash',
      role: 'CUSTOMER',
      customerId: customer.id,
    },
  });
  const clearing = await prisma.financialAccount.create({
    data: {
      accountNumber: `SYS-CLEAR-USD-NOTIFY-${suffix}`,
      accountType: 'SYSTEM_CLEARING',
      normalBalance: 'DEBIT',
      currencyCode: 'USD',
      allowNegativeBalance: true,
    },
  });
  const wallet = await prisma.financialAccount.create({
    data: {
      accountNumber: `WAL-USD-NOTIFY-${suffix}`,
      customerId: customer.id,
      accountType: 'CUSTOMER_WALLET',
      normalBalance: 'CREDIT',
      currencyCode: 'USD',
    },
  });

  return {
    customerId: customer.id,
    userId: user.id,
    userEmail: user.email,
    userRole: 'CUSTOMER',
    clearingId: clearing.id,
    walletId: wallet.id,
  };
}

async function enqueue(
  recipientAccountId: string,
  deduplicationKey: string,
  options: { maxAttempts?: number; resourceId?: string } = {},
): Promise<void> {
  await prisma.$transaction((tx) =>
    enqueueNotificationInTx(tx, {
      deduplicationKey,
      eventType: 'PAYMENT_SUCCEEDED',
      channel: 'EMAIL',
      recipientAccountId,
      resourceType: 'PAYMENT',
      resourceId: options.resourceId ?? 'PAY-NOTIFY-0001',
      payload: { amountMinor: '2500', currencyCode: 'USD', status: 'SUCCEEDED' },
      correlationId: 'corr-notify-test',
      maxAttempts: options.maxAttempts ?? 3,
    }),
  );
}

function at(baseMs: number, offsetMs: number): () => Date {
  return () => new Date(baseMs + offsetMs);
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('FinCore Milestone 4 Stage B — durable notification delivery worker', () => {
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

  it('delivers a pending notification and marks it SENT exactly once', async () => {
    const { walletId } = await setupFixtures();
    await enqueue(walletId, 'notify-success-0001');
    const adapter = new RecordingAdapter();
    const worker = new NotificationWorker(prisma, adapter, { batchSize: 10 });

    const result = await worker.runOnce();

    expect(result).toEqual({ claimed: 1, sent: 1, failed: 0, deadLettered: 0, stale: 0 });
    expect(adapter.calls).toHaveLength(1);
    expect(adapter.calls[0]?.recipientAccountId).toBe(walletId);

    const row = await prisma.notificationOutbox.findFirstOrThrow();
    expect(row.status).toBe('SENT');
    expect(row.attemptCount).toBe(1);
    expect(row.sentAt).not.toBeNull();
    expect(row.nextRetryAt).toBeNull();
    expect(row.lockedUntil).toBeNull();
    expect(row.processingStartedAt).toBeNull();
    expect(row.deliveryMode).toBe('MOCK');

    // A second run must not re-send a SENT notification.
    const second = await worker.runOnce();
    expect(second.claimed).toBe(0);
    expect(adapter.calls).toHaveLength(1);
  });

  it('retries a transient failure with exponential backoff and then succeeds', async () => {
    const { walletId } = await setupFixtures();
    await enqueue(walletId, 'notify-retry-0001', { maxAttempts: 3 });
    const base = Date.UTC(2026, 0, 1, 0, 0, 0);
    let offset = 0;
    const adapter = new RecordingAdapter([
      { delivered: false, mode: 'MOCK', error: 'Transient mock outage', retryable: true },
    ]);
    const worker = new NotificationWorker(prisma, adapter, {
      batchSize: 10,
      backoffBaseMs: 1000,
      backoffMaxMs: 5000,
      now: () => new Date(base + offset),
    });

    const first = await worker.runOnce();
    expect(first).toMatchObject({ claimed: 1, sent: 0, failed: 1, deadLettered: 0 });

    let row = await prisma.notificationOutbox.findFirstOrThrow();
    expect(row.status).toBe('FAILED');
    expect(row.attemptCount).toBe(1);
    expect(row.lockedUntil).toBeNull();
    expect(row.processingStartedAt).toBeNull();
    expect(row.nextRetryAt?.getTime()).toBe(base + 1000);

    // Before nextRetryAt the row is not eligible.
    offset = 500;
    const tooEarly = await worker.runOnce();
    expect(tooEarly.claimed).toBe(0);

    offset = 1000;
    const second = await worker.runOnce();
    expect(second).toMatchObject({ claimed: 1, sent: 1, failed: 0, deadLettered: 0 });
    row = await prisma.notificationOutbox.findFirstOrThrow();
    expect(row.status).toBe('SENT');
    expect(row.attemptCount).toBe(2);
    expect(adapter.calls).toHaveLength(2);
  });

  it('moves a permanent failure to terminal dead-letter state without retrying', async () => {
    const { walletId } = await setupFixtures();
    await enqueue(walletId, 'notify-permanent-0001', { maxAttempts: 3 });
    const adapter = new RecordingAdapter([
      { delivered: false, mode: 'MOCK', error: 'Permanent mock rejection', retryable: false },
    ]);
    const worker = new NotificationWorker(prisma, adapter, { batchSize: 10 });

    const first = await worker.runOnce();
    expect(first).toMatchObject({ claimed: 1, sent: 0, failed: 0, deadLettered: 1 });

    const row = await prisma.notificationOutbox.findFirstOrThrow();
    expect(row.status).toBe('FAILED');
    expect(row.attemptCount).toBe(1);
    expect(row.nextRetryAt).toBeNull();
    expect(row.deadLetteredAt).not.toBeNull();
    expect(row.lastError).toContain('Permanent mock rejection');

    const second = await worker.runOnce();
    expect(second.claimed).toBe(0);
    expect(adapter.calls).toHaveLength(1);
  });

  it('enforces maxAttempts and stops retrying after exhaustion', async () => {
    const { walletId } = await setupFixtures();
    await enqueue(walletId, 'notify-exhaust-0001', { maxAttempts: 2 });
    const base = Date.UTC(2026, 0, 1, 0, 0, 0);
    let offset = 0;
    const adapter = new RecordingAdapter([
      { delivered: false, mode: 'MOCK', error: 'Transient one', retryable: true },
      { delivered: false, mode: 'MOCK', error: 'Transient two', retryable: true },
    ]);
    const worker = new NotificationWorker(prisma, adapter, {
      batchSize: 10,
      backoffBaseMs: 1000,
      backoffMaxMs: 5000,
      now: () => new Date(base + offset),
    });

    await worker.runOnce();
    offset = 1000;
    const second = await worker.runOnce();
    expect(second).toMatchObject({ claimed: 1, sent: 0, failed: 0, deadLettered: 1 });

    const row = await prisma.notificationOutbox.findFirstOrThrow();
    expect(row.status).toBe('FAILED');
    expect(row.attemptCount).toBe(2);
    expect(row.nextRetryAt).toBeNull();
    expect(row.deadLetteredAt).not.toBeNull();

    offset = 60 * 60 * 1000;
    const third = await worker.runOnce();
    expect(third.claimed).toBe(0);
    expect(adapter.calls).toHaveLength(2);
  });

  it('prevents two concurrent workers from claiming the same notification', async () => {
    const { walletId } = await setupFixtures();
    await enqueue(walletId, 'notify-concurrent-0001');
    const adapterA = new RecordingAdapter();
    const adapterB = new RecordingAdapter();
    const workerA = new NotificationWorker(prisma, adapterA, { batchSize: 10, leaseMs: 60_000 });
    const workerB = new NotificationWorker(prisma, adapterB, { batchSize: 10, leaseMs: 60_000 });

    const [resultA, resultB] = await Promise.all([workerA.runOnce(), workerB.runOnce()]);

    expect(resultA.claimed + resultB.claimed).toBe(1);
    expect(resultA.sent + resultB.sent).toBe(1);
    expect(adapterA.calls.length + adapterB.calls.length).toBe(1);
    expect(await prisma.notificationOutbox.count()).toBe(1);
    const row = await prisma.notificationOutbox.findFirstOrThrow();
    expect(row.status).toBe('SENT');
    expect(row.attemptCount).toBe(1);
  });

  it('recovers a notification abandoned by a crashed worker after the lease expires', async () => {
    const { walletId } = await setupFixtures();
    await enqueue(walletId, 'notify-recovery-0001', { maxAttempts: 3 });
    const base = Date.UTC(2026, 0, 1, 0, 0, 0);
    const crashedAdapter = new RecordingAdapter();
    const crashedWorker = new NotificationWorker(prisma, crashedAdapter, {
      batchSize: 10,
      leaseMs: 1000,
      now: at(base, 0),
    });

    const claimed = await crashedWorker.claimBatch(1);
    expect(claimed).toHaveLength(1);
    let row = await prisma.notificationOutbox.findFirstOrThrow();
    expect(row.attemptCount).toBe(1);
    expect(row.lockedUntil?.getTime()).toBe(base + 1000);
    expect(row.processingStartedAt?.getTime()).toBe(base);

    // Simulate a crash: no completion is written. Before the lease expires, another
    // worker must not claim the row.
    const earlyAdapter = new RecordingAdapter();
    const earlyWorker = new NotificationWorker(prisma, earlyAdapter, {
      batchSize: 10,
      leaseMs: 1000,
      now: at(base, 500),
    });
    expect((await earlyWorker.runOnce()).claimed).toBe(0);

    // After lease expiry the row is recovered and processed.
    const recoveryAdapter = new RecordingAdapter();
    const recoveryWorker = new NotificationWorker(prisma, recoveryAdapter, {
      batchSize: 10,
      leaseMs: 1000,
      now: at(base, 1500),
    });
    const recovered = await recoveryWorker.runOnce();
    expect(recovered).toMatchObject({ claimed: 1, sent: 1 });
    row = await prisma.notificationOutbox.findFirstOrThrow();
    expect(row.status).toBe('SENT');
    expect(row.attemptCount).toBe(2);
    expect(recoveryAdapter.calls).toHaveLength(1);
  });

  it('dead-letters a crashed notification when the only permitted attempt expires', async () => {
    const { walletId } = await setupFixtures();
    await enqueue(walletId, 'notify-final-only-0001', { maxAttempts: 1 });
    const base = Date.UTC(2026, 0, 1, 0, 0, 0);

    // Claim the only permitted attempt, then simulate a crash (no completion write).
    const crashedWorker = new NotificationWorker(prisma, new RecordingAdapter(), {
      batchSize: 10,
      leaseMs: 1000,
      now: at(base, 0),
    });
    expect(await crashedWorker.claimBatch(1)).toHaveLength(1);

    let row = await prisma.notificationOutbox.findFirstOrThrow();
    expect(row.status).toBe('PENDING');
    expect(row.attemptCount).toBe(1);
    expect(row.maxAttempts).toBe(1);
    expect(row.lockedUntil?.getTime()).toBe(base + 1000);
    expect(row.processingStartedAt?.getTime()).toBe(base);
    expect(row.nextRetryAt).toBeNull();
    expect(row.deadLetteredAt).toBeNull();

    // Before lease expiry the row must not be recovered.
    const earlyWorker = new NotificationWorker(prisma, new RecordingAdapter(), {
      batchSize: 10,
      leaseMs: 1000,
      now: at(base, 500),
    });
    const early = await earlyWorker.runOnce();
    expect(early.claimed).toBe(0);
    expect(early.deadLettered).toBe(0);
    row = await prisma.notificationOutbox.findFirstOrThrow();
    expect(row.deadLetteredAt).toBeNull();

    // After lease expiry the final attempt is atomically dead-lettered.
    const recoveryAdapter = new RecordingAdapter();
    const recoveryWorker = new NotificationWorker(prisma, recoveryAdapter, {
      batchSize: 10,
      leaseMs: 1000,
      now: at(base, 1500),
    });
    const recovered = await recoveryWorker.runOnce();
    expect(recovered.claimed).toBe(0);
    expect(recovered.deadLettered).toBe(1);
    expect(recoveryAdapter.calls).toHaveLength(0);

    row = await prisma.notificationOutbox.findFirstOrThrow();
    expect(row.status).toBe('FAILED');
    expect(row.attemptCount).toBe(1);
    expect(row.maxAttempts).toBe(1);
    expect(row.nextRetryAt).toBeNull();
    expect(row.deadLetteredAt?.getTime()).toBe(base + 1500);
    expect(row.lockedUntil).toBeNull();
    expect(row.processingStartedAt).toBeNull();
  });

  it('dead-letters a crashed notification on the final attempt when maxAttempts > 1', async () => {
    const { walletId } = await setupFixtures();
    await enqueue(walletId, 'notify-final-multi-0001', { maxAttempts: 2 });
    const base = Date.UTC(2026, 0, 1, 0, 0, 0);
    let offset = 0;

    // First attempt fails transiently, scheduling a retry.
    const firstAdapter = new RecordingAdapter([
      { delivered: false, mode: 'MOCK', error: 'Transient mock outage', retryable: true },
    ]);
    const firstWorker = new NotificationWorker(prisma, firstAdapter, {
      batchSize: 10,
      leaseMs: 1000,
      backoffBaseMs: 1000,
      now: () => new Date(base + offset),
    });
    expect(await firstWorker.runOnce()).toMatchObject({ claimed: 1, failed: 1 });

    // Claim the final permitted attempt, then simulate a crash before completion.
    offset = 1000;
    const crashedWorker = new NotificationWorker(prisma, new RecordingAdapter(), {
      batchSize: 10,
      leaseMs: 1000,
      now: at(base, 1000),
    });
    expect(await crashedWorker.claimBatch(1)).toHaveLength(1);

    let row = await prisma.notificationOutbox.findFirstOrThrow();
    expect(row.status).toBe('FAILED');
    expect(row.attemptCount).toBe(2);
    expect(row.maxAttempts).toBe(2);
    expect(row.lockedUntil?.getTime()).toBe(base + 2000);
    expect(row.deadLetteredAt).toBeNull();

    // After the final lease expires the row becomes an explicit dead letter.
    const recoveryWorker = new NotificationWorker(prisma, new RecordingAdapter(), {
      batchSize: 10,
      leaseMs: 1000,
      now: at(base, 2500),
    });
    const recovered = await recoveryWorker.runOnce();
    expect(recovered.claimed).toBe(0);
    expect(recovered.deadLettered).toBe(1);

    row = await prisma.notificationOutbox.findFirstOrThrow();
    expect(row.status).toBe('FAILED');
    expect(row.attemptCount).toBe(2);
    expect(row.maxAttempts).toBe(2);
    expect(row.nextRetryAt).toBeNull();
    expect(row.deadLetteredAt?.getTime()).toBe(base + 2500);
    expect(row.lockedUntil).toBeNull();
    expect(row.processingStartedAt).toBeNull();
  });

  it('recovers an expired lease before the final attempt without dead-lettering it', async () => {
    const { walletId } = await setupFixtures();
    await enqueue(walletId, 'notify-final-not-yet-0001', { maxAttempts: 3 });
    const base = Date.UTC(2026, 0, 1, 0, 0, 0);

    const crashedWorker = new NotificationWorker(prisma, new RecordingAdapter(), {
      batchSize: 10,
      leaseMs: 1000,
      now: at(base, 0),
    });
    expect(await crashedWorker.claimBatch(1)).toHaveLength(1);

    // Attempt 1 of 3: the expired lease is recoverable by the normal claim path,
    // not terminal.
    const recoveryAdapter = new RecordingAdapter();
    const recoveryWorker = new NotificationWorker(prisma, recoveryAdapter, {
      batchSize: 10,
      leaseMs: 1000,
      now: at(base, 1500),
    });
    const recovered = await recoveryWorker.runOnce();
    expect(recovered.claimed).toBe(1);
    expect(recovered.sent).toBe(1);
    expect(recovered.deadLettered).toBe(0);
    expect(recoveryAdapter.calls).toHaveLength(1);

    const row = await prisma.notificationOutbox.findFirstOrThrow();
    expect(row.status).toBe('SENT');
    expect(row.attemptCount).toBe(2);
    expect(row.deadLetteredAt).toBeNull();
  });

  it('never claims or re-dead-letters a notification after final-attempt recovery', async () => {
    const { walletId } = await setupFixtures();
    await enqueue(walletId, 'notify-final-terminal-0001', { maxAttempts: 1 });
    const base = Date.UTC(2026, 0, 1, 0, 0, 0);

    const crashedWorker = new NotificationWorker(prisma, new RecordingAdapter(), {
      batchSize: 10,
      leaseMs: 1000,
      now: at(base, 0),
    });
    await crashedWorker.claimBatch(1);

    const recoveryWorker = new NotificationWorker(prisma, new RecordingAdapter(), {
      batchSize: 10,
      leaseMs: 1000,
      now: at(base, 1500),
    });
    expect((await recoveryWorker.runOnce()).deadLettered).toBe(1);

    const deadLetteredRow = await prisma.notificationOutbox.findFirstOrThrow();
    const deadLetteredAt = deadLetteredRow.deadLetteredAt?.getTime();
    expect(deadLetteredAt).not.toBeUndefined();

    // Much later, the terminal row must never be claimed, retried or re-marked.
    const laterAdapter = new RecordingAdapter();
    const laterWorker = new NotificationWorker(prisma, laterAdapter, {
      batchSize: 10,
      leaseMs: 1000,
      now: at(base, 60 * 60 * 1000),
    });
    const later = await laterWorker.runOnce();
    expect(later.claimed).toBe(0);
    expect(later.deadLettered).toBe(0);
    expect(laterAdapter.calls).toHaveLength(0);

    const row = await prisma.notificationOutbox.findFirstOrThrow();
    expect(row.status).toBe('FAILED');
    expect(row.attemptCount).toBe(1);
    expect(row.deadLetteredAt?.getTime()).toBe(deadLetteredAt);
  });

  it('does not let a stale worker complete a notification dead-lettered by lease recovery', async () => {
    const { walletId } = await setupFixtures();
    await enqueue(walletId, 'notify-final-race-0001', { maxAttempts: 1 });
    const base = Date.UTC(2026, 0, 1, 0, 0, 0);

    const adapter = new DeferredAdapter();
    const staleWorker = new NotificationWorker(prisma, adapter, {
      batchSize: 10,
      leaseMs: 1000,
      now: at(base, 0),
    });
    const staleRun = staleWorker.runOnce();
    await waitFor(() => adapter.calls === 1);

    // While the original delivery is still in flight, another worker sweeps the
    // expired final attempt into the terminal state.
    const recoveryWorker = new NotificationWorker(prisma, new RecordingAdapter(), {
      batchSize: 10,
      leaseMs: 1000,
      now: at(base, 1500),
    });
    expect((await recoveryWorker.runOnce()).deadLettered).toBe(1);

    // The stale worker finally reports success, but must not resurrect the row.
    adapter.complete();
    const staleResult = await staleRun;
    expect(staleResult.sent).toBe(0);
    expect(staleResult.stale).toBe(1);

    const row = await prisma.notificationOutbox.findFirstOrThrow();
    expect(row.status).toBe('FAILED');
    expect(row.sentAt).toBeNull();
    expect(row.deadLetteredAt).not.toBeNull();
    expect(row.attemptCount).toBe(1);
  });

  it('does not create duplicate outbox rows for duplicate enqueue attempts', async () => {
    const { walletId } = await setupFixtures();
    await enqueue(walletId, 'notify-dedupe-0001');
    await enqueue(walletId, 'notify-dedupe-0001');
    expect(await prisma.notificationOutbox.count()).toBe(1);

    const adapter = new RecordingAdapter();
    const worker = new NotificationWorker(prisma, adapter, { batchSize: 10 });
    await worker.runOnce();
    await worker.runOnce();

    expect(await prisma.notificationOutbox.count()).toBe(1);
    expect(adapter.calls).toHaveLength(1);
    expect((await prisma.notificationOutbox.findFirstOrThrow()).status).toBe('SENT');
  });

  it('preserves recipient boundaries across multiple tenants', async () => {
    const first = await setupFixtures('01');
    const second = await setupFixtures('02');
    await enqueue(first.walletId, 'notify-tenant-0001', { resourceId: 'PAY-TENANT-01' });
    await enqueue(second.walletId, 'notify-tenant-0002', { resourceId: 'PAY-TENANT-02' });
    const adapter = new RecordingAdapter();
    const worker = new NotificationWorker(prisma, adapter, { batchSize: 10 });

    const result = await worker.runOnce();
    expect(result.sent).toBe(2);
    expect(adapter.calls).toHaveLength(2);

    const pairs = adapter.calls
      .map((call) => `${call.recipientAccountId}:${call.resourceId}`)
      .sort();
    expect(pairs).toEqual(
      [`${first.walletId}:PAY-TENANT-01`, `${second.walletId}:PAY-TENANT-02`].sort(),
    );

    const rows = await prisma.notificationOutbox.findMany({ orderBy: { createdAt: 'asc' } });
    expect(rows.map((row) => row.recipientAccountId).sort()).toEqual(
      [first.walletId, second.walletId].sort(),
    );
    expect(rows.every((row) => row.status === 'SENT')).toBe(true);
  });

  it('never mutates ledger state when notification delivery fails', async () => {
    const fixtures = await setupFixtures();
    const provider = new SandboxMockPaymentProvider({
      webhookSecret: WEBHOOK_SECRET,
      replayWindowSeconds: 300,
    });
    const auth = {
      userId: fixtures.userId,
      email: fixtures.userEmail,
      role: fixtures.userRole,
      customerId: fixtures.customerId,
    };

    const initiated = await initiatePayment(prisma, provider, {
      auth,
      idempotencyKey: 'pay-notify-safety-0001',
      accountId: fixtures.walletId,
      amountMinor: 2500n,
      currencyCode: 'USD',
      description: 'Notification financial-safety test',
      correlationId: 'corr-notify-safety',
    });
    const payment = initiated.body.data.payment;
    const providerReference = payment.providerReference;
    if (providerReference === null) {
      throw new Error('Expected a sandbox provider reference');
    }

    const payload: WebhookPayload = {
      eventId: 'evt-notify-safety-0001',
      eventType: 'payment.succeeded',
      providerReference,
      amountMinor: payment.amountMinor,
      currencyCode: payment.currencyCode,
    };
    const settlement = await processVerifiedWebhookEvent(prisma, {
      providerName: 'sandbox_mock',
      rawBody: Buffer.from(JSON.stringify(payload), 'utf8'),
      eventTimestamp: new Date(),
      payload,
      correlationId: 'corr-notify-safety-webhook',
    });
    expect(settlement.status).toBe('processed');

    const settledPayment = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
    expect(settledPayment.status).toBe('SUCCEEDED');
    const journalsBefore = await prisma.ledgerJournal.count();
    const entriesBefore = await prisma.ledgerEntry.count();
    const balanceBefore = (await getAccountBalances(prisma, fixtures.walletId)).ledgerBalanceMinor;
    expect(journalsBefore).toBe(1);
    expect(entriesBefore).toBe(2);
    expect(balanceBefore).toBe(2500n);
    expect(await prisma.notificationOutbox.count()).toBe(2);

    // Every delivery attempt fails. Financial state must be untouched and the payment
    // must remain settled.
    const failingAdapter = new RecordingAdapter([
      { delivered: false, mode: 'MOCK', error: 'Transient mock outage', retryable: true },
      { delivered: false, mode: 'MOCK', error: 'Transient mock outage', retryable: true },
    ]);
    const failingWorker = new NotificationWorker(prisma, failingAdapter, { batchSize: 10 });
    const failedRun = await failingWorker.runOnce();
    expect(failedRun.claimed).toBe(2);
    expect(failedRun.sent).toBe(0);

    expect((await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } })).status).toBe(
      'SUCCEEDED',
    );
    expect(await prisma.ledgerJournal.count()).toBe(journalsBefore);
    expect(await prisma.ledgerEntry.count()).toBe(entriesBefore);
    expect((await getAccountBalances(prisma, fixtures.walletId)).ledgerBalanceMinor).toBe(
      balanceBefore,
    );
    const failedRows = await prisma.notificationOutbox.findMany();
    expect(failedRows.every((row) => row.status === 'FAILED')).toBe(true);

    // A later delivery success still cannot touch the ledger.
    const successAdapter = new RecordingAdapter();
    const successWorker = new NotificationWorker(prisma, successAdapter, {
      batchSize: 10,
      now: () => new Date(Date.now() + 60 * 60 * 1000),
    });
    const successRun = await successWorker.runOnce();
    expect(successRun.sent).toBe(2);

    expect((await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } })).status).toBe(
      'SUCCEEDED',
    );
    expect(await prisma.ledgerJournal.count()).toBe(journalsBefore);
    expect(await prisma.ledgerEntry.count()).toBe(entriesBefore);
    expect((await getAccountBalances(prisma, fixtures.walletId)).ledgerBalanceMinor).toBe(
      balanceBefore,
    );
  });

  it('stops gracefully after finishing an in-flight delivery', async () => {
    const { walletId } = await setupFixtures();
    await enqueue(walletId, 'notify-shutdown-0001');
    const adapter = new DeferredAdapter();
    const worker = new NotificationWorker(prisma, adapter, {
      batchSize: 10,
      pollIntervalMs: 20,
      leaseMs: 60_000,
    });

    worker.start();
    expect(worker.isStarted()).toBe(true);
    await waitFor(() => adapter.calls === 1);

    const stopPromise = worker.stop();
    adapter.complete();
    await stopPromise;

    expect(worker.isStarted()).toBe(false);
    const row = await prisma.notificationOutbox.findFirstOrThrow();
    expect(row.status).toBe('SENT');
    expect(row.attemptCount).toBe(1);

    // No new work is claimed after shutdown.
    const afterStop = await worker.runOnce();
    expect(afterStop.claimed).toBe(0);
  });

  it('keeps the MOCK adapter clearly non-production', async () => {
    const { walletId } = await setupFixtures();
    await enqueue(walletId, 'notify-mock-label-0001');
    const worker = new NotificationWorker(prisma, new MockNotificationAdapter(), { batchSize: 10 });
    await worker.runOnce();

    const row = await prisma.notificationOutbox.findFirstOrThrow();
    expect(row.deliveryMode).toBe('MOCK');
    expect(row.status).toBe('SENT');
  });
});
