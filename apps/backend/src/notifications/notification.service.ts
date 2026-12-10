import {
  type NotificationChannel,
  type NotificationEventType,
  type Prisma,
  type PrismaClient,
} from '@prisma/client';
import { type NotificationAdapter } from './notification.adapter.js';
import { NotificationWorker } from './notification.worker.js';

export {
  MockNotificationAdapter,
  type NotificationAdapter,
  type NotificationDeliveryResult,
} from './notification.adapter.js';

/**
 * Enqueues a durable notification outbox record inside an active database transaction.
 * Uses `deduplicationKey` with ON CONFLICT DO NOTHING so duplicate logical events
 * never produce duplicate outbox rows.
 *
 * The outbox write is intentionally part of the caller's financial transaction: it is
 * durable with the settlement, but delivery happens later and can never roll it back.
 */
export async function enqueueNotificationInTx(
  tx: Prisma.TransactionClient,
  input: {
    deduplicationKey: string;
    eventType: NotificationEventType;
    channel: NotificationChannel;
    recipientAccountId: string;
    resourceType: string;
    resourceId: string;
    payload: Prisma.InputJsonValue;
    correlationId: string;
    maxAttempts?: number | undefined;
  },
): Promise<void> {
  // Single atomic INSERT ... ON CONFLICT DO NOTHING. The unique deduplication key
  // is the concurrency boundary; a concurrent duplicate must not abort the caller's
  // payment/webhook transaction.
  await tx.notificationOutbox.createMany({
    data: [
      {
        deduplicationKey: input.deduplicationKey,
        eventType: input.eventType,
        channel: input.channel,
        recipientAccountId: input.recipientAccountId,
        resourceType: input.resourceType,
        resourceId: input.resourceId,
        status: 'PENDING',
        deliveryMode: 'MOCK',
        maxAttempts: input.maxAttempts ?? 3,
        payload: input.payload,
        correlationId: input.correlationId,
      },
    ],
    skipDuplicates: true,
  });
}

/**
 * One-shot helper preserved for operational scripts and existing callers.
 * The long-running entry point is `NotificationWorker`, which adds atomic leasing,
 * crash recovery, bounded exponential backoff, and graceful shutdown.
 */
export async function dispatchPendingNotifications(
  prisma: PrismaClient,
  adapter: NotificationAdapter,
  options: { limit?: number } = {},
): Promise<{ processed: number; sent: number; failed: number }> {
  const worker = new NotificationWorker(
    prisma,
    adapter,
    options.limit === undefined ? {} : { batchSize: options.limit },
  );
  const outcome = await worker.runOnce();
  return {
    processed: outcome.claimed,
    sent: outcome.sent,
    failed: outcome.failed + outcome.deadLettered,
  };
}
