import {
  type NotificationChannel,
  type NotificationEventType,
  type Prisma,
  type PrismaClient,
} from '@prisma/client';
import { logEvent } from '../lib/logger.js';
import {
  type NotificationAdapter,
  type NotificationDeliveryResult,
} from './notification.adapter.js';

/**
 * A row atomically claimed for delivery. `attempt_count` is the value AFTER the claim
 * increment, which is used as an optimistic guard on completion so a stale worker
 * whose lease expired cannot overwrite a newer claim.
 */
interface ClaimedNotificationRow {
  id: string;
  event_type: NotificationEventType;
  channel: NotificationChannel;
  recipient_account_id: string;
  resource_id: string;
  payload: Prisma.JsonValue;
  correlation_id: string;
  attempt_count: number;
  max_attempts: number;
}

/** Minimal row shape returned by the final-attempt lease recovery sweep. */
interface RecoveredNotificationRow {
  id: string;
  event_type: NotificationEventType;
  channel: NotificationChannel;
  attempt_count: number;
  max_attempts: number;
}

export interface NotificationWorkerOptions {
  /** Poll interval while running continuously. */
  pollIntervalMs?: number;
  /** Maximum rows claimed per poll. */
  batchSize?: number;
  /** Lease duration; a crashed worker's row becomes claimable after this. */
  leaseMs?: number;
  /** Base delay for exponential backoff. */
  backoffBaseMs?: number;
  /** Maximum retry delay (cap). */
  backoffMaxMs?: number;
  /** Per-delivery timeout; a timeout is treated as a retryable failure. */
  deliveryTimeoutMs?: number;
  /** Injectable clock for deterministic tests. */
  now?: () => Date;
}

export interface NotificationWorkerRunResult {
  claimed: number;
  sent: number;
  failed: number;
  deadLettered: number;
  stale: number;
}

type ProcessOutcome = 'sent' | 'failed' | 'dead_lettered' | 'stale';

/**
 * Durable PostgreSQL-backed notification worker.
 *
 * Financial safety: this worker only reads and updates `notification_outbox`. It never
 * touches ledger journals, ledger entries, payments, or balances, so notification
 * success/failure cannot settle, reverse, or duplicate a financial transaction.
 *
 * Concurrency: rows are claimed with `FOR UPDATE SKIP LOCKED` and leased via
 * `locked_until`. A lease expiry makes an interrupted row eligible again. Delivery is
 * at-least-once; the MOCK adapter has no external side effects.
 */
export class NotificationWorker {
  private readonly prisma: PrismaClient;
  private readonly adapter: NotificationAdapter;
  private readonly pollIntervalMs: number;
  private readonly batchSize: number;
  private readonly leaseMs: number;
  private readonly backoffBaseMs: number;
  private readonly backoffMaxMs: number;
  private readonly deliveryTimeoutMs: number;
  private readonly now: () => Date;

  private timer: NodeJS.Timeout | null = null;
  private tickPromise: Promise<void> | null = null;
  private stopping = false;

  public constructor(
    prisma: PrismaClient,
    adapter: NotificationAdapter,
    options: NotificationWorkerOptions = {},
  ) {
    if ((options.batchSize ?? 1) < 1) {
      throw new Error('NotificationWorker batchSize must be at least 1');
    }
    this.prisma = prisma;
    this.adapter = adapter;
    this.pollIntervalMs = options.pollIntervalMs ?? 5000;
    this.batchSize = options.batchSize ?? 25;
    this.leaseMs = options.leaseMs ?? 60_000;
    this.backoffBaseMs = options.backoffBaseMs ?? 1000;
    this.backoffMaxMs = options.backoffMaxMs ?? 300_000;
    this.deliveryTimeoutMs = options.deliveryTimeoutMs ?? 10_000;
    this.now = options.now ?? (() => new Date());
  }

  public isStarted(): boolean {
    return this.timer !== null;
  }

  public start(): void {
    if (this.timer !== null) {
      return;
    }
    this.stopping = false;
    logEvent('info', 'notification_worker_started', {
      mode: this.adapter.mode,
      pollIntervalMs: this.pollIntervalMs,
      batchSize: this.batchSize,
      leaseMs: this.leaseMs,
    });
    this.timer = setInterval(() => {
      this.scheduleTick();
    }, this.pollIntervalMs);
    this.scheduleTick();
  }

  /**
   * Graceful shutdown: stop polling, wait for an in-flight batch to finish, and leave
   * no timer behind. Rows claimed by a force-killed process are recovered after their
   * lease expires.
   */
  public async stop(): Promise<void> {
    this.stopping = true;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.tickPromise !== null) {
      await this.tickPromise;
    }
    logEvent('info', 'notification_worker_stopped', { mode: this.adapter.mode });
  }

  /**
   * Processes at most one batch. Exposed for tests and one-shot operational runs.
   */
  public async runOnce(): Promise<NotificationWorkerRunResult> {
    // Recover final-attempt rows whose worker died after taking its last lease. This
    // must run before claiming: `claimBatch` intentionally refuses any row whose
    // `attempt_count` has reached `max_attempts`, so without this sweep such a row
    // would remain stuck forever with no terminal marker.
    const recovered = await this.recoverExpiredFinalAttempts();
    const rows = await this.claimBatch(this.batchSize);
    const result: NotificationWorkerRunResult = {
      claimed: rows.length,
      sent: 0,
      failed: 0,
      deadLettered: recovered,
      stale: 0,
    };

    for (const row of rows) {
      const outcome = await this.processClaimed(row);
      if (outcome === 'sent') {
        result.sent += 1;
      } else if (outcome === 'failed') {
        result.failed += 1;
      } else if (outcome === 'dead_lettered') {
        result.deadLettered += 1;
      } else {
        result.stale += 1;
      }
    }

    if (result.claimed > 0) {
      logEvent('info', 'notification_worker_batch_processed', { ...result });
    }
    return result;
  }

  /**
   * Atomically claims eligible PENDING/retryable FAILED rows.
   *
   * The claim increments `attempt_count`, records `processing_started_at`, and sets a
   * `locked_until` lease in one statement. `SKIP LOCKED` lets concurrent workers pick
   * different rows instead of blocking or double-processing.
   */
  public async claimBatch(limit: number): Promise<ClaimedNotificationRow[]> {
    if (limit < 1) {
      return [];
    }
    const now = this.now();
    const leaseUntil = new Date(now.getTime() + this.leaseMs);

    return this.prisma.$queryRaw<ClaimedNotificationRow[]>`
      WITH candidates AS (
        SELECT "id"
        FROM "notification_outbox"
        WHERE "status" IN ('PENDING'::"NotificationStatus", 'FAILED'::"NotificationStatus")
          AND "dead_lettered_at" IS NULL
          AND "attempt_count" < "max_attempts"
          AND ("next_retry_at" IS NULL OR "next_retry_at" <= ${now})
          AND ("locked_until" IS NULL OR "locked_until" <= ${now})
        ORDER BY "created_at" ASC
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      )
      UPDATE "notification_outbox" AS n
      SET "attempt_count" = n."attempt_count" + 1,
          "processing_started_at" = ${now},
          "locked_until" = ${leaseUntil},
          "updated_at" = ${now}
      FROM candidates
      WHERE n."id" = candidates."id"
      RETURNING
        n."id",
        n."event_type",
        n."channel",
        n."recipient_account_id",
        n."resource_id",
        n."payload",
        n."correlation_id",
        n."attempt_count",
        n."max_attempts"
    `;
  }

  /**
   * Final-attempt crash recovery.
   *
   * A worker can claim the last permitted attempt and die before recording a result.
   * Its lease then expires, but the normal claim query correctly refuses to claim the
   * row because `attempt_count` has reached `max_attempts`. Without this sweep the row
   * would remain `PENDING`/`FAILED` forever with `next_retry_at = NULL` and no terminal
   * marker.
   *
   * The transition is a single atomic statement with `FOR UPDATE SKIP LOCKED`, so
   * concurrent workers cannot dead-letter the same row twice or race the normal
   * completion path. `attempt_count` and `max_attempts` are preserved; only the
   * terminal marker and lease fields change.
   */
  public async recoverExpiredFinalAttempts(): Promise<number> {
    const now = this.now();
    const recovered = await this.prisma.$queryRaw<RecoveredNotificationRow[]>`
      WITH candidates AS (
        SELECT "id"
        FROM "notification_outbox"
        WHERE "status" IN ('PENDING'::"NotificationStatus", 'FAILED'::"NotificationStatus")
          AND "dead_lettered_at" IS NULL
          AND "attempt_count" >= "max_attempts"
          AND "locked_until" IS NOT NULL
          AND "locked_until" <= ${now}
        ORDER BY "locked_until" ASC
        FOR UPDATE SKIP LOCKED
      )
      UPDATE "notification_outbox" AS n
      SET "status" = 'FAILED'::"NotificationStatus",
          "next_retry_at" = NULL,
          "dead_lettered_at" = ${now},
          "locked_until" = NULL,
          "processing_started_at" = NULL,
          "last_error" = COALESCE(
            n."last_error",
            'Dead-lettered after lease expiry on final permitted attempt'
          ),
          "updated_at" = ${now}
      FROM candidates
      WHERE n."id" = candidates."id"
      RETURNING
        n."id",
        n."event_type",
        n."channel",
        n."attempt_count",
        n."max_attempts"
    `;

    for (const row of recovered) {
      logEvent('warn', 'notification_final_attempt_dead_lettered', {
        notificationId: row.id,
        eventType: row.event_type,
        channel: row.channel,
        attemptCount: row.attempt_count,
        maxAttempts: row.max_attempts,
      });
    }
    return recovered.length;
  }

  private scheduleTick(): void {
    if (this.stopping || this.tickPromise !== null) {
      return;
    }
    this.tickPromise = this.runOnce()
      .then(() => undefined)
      .catch((err: unknown) => {
        logEvent('error', 'notification_worker_tick_failed', {
          error: err instanceof Error ? err.message.slice(0, 200) : 'Unknown worker error',
        });
      })
      .finally(() => {
        this.tickPromise = null;
      });
  }

  private async processClaimed(row: ClaimedNotificationRow): Promise<ProcessOutcome> {
    const result = await this.deliver(row);
    const now = this.now();

    if (result.delivered) {
      const updated = await this.prisma.notificationOutbox.updateMany({
        where: {
          id: row.id,
          attemptCount: row.attempt_count,
          status: { in: ['PENDING', 'FAILED'] },
          // A final-attempt lease may have been swept into dead-letter while this
          // delivery was still in flight. Never resurrect a terminal row.
          deadLetteredAt: null,
        },
        data: {
          status: 'SENT',
          deliveryMode: result.mode,
          sentAt: now,
          nextRetryAt: null,
          lockedUntil: null,
          processingStartedAt: null,
          deadLetteredAt: null,
          lastError: null,
        },
      });
      if (updated.count !== 1) {
        logEvent('warn', 'notification_worker_stale_completion', {
          notificationId: row.id,
          attemptCount: row.attempt_count,
        });
        return 'stale';
      }
      logEvent('info', 'notification_delivered', {
        notificationId: row.id,
        eventType: row.event_type,
        channel: row.channel,
        attemptCount: row.attempt_count,
        mode: result.mode,
      });
      return 'sent';
    }

    const retryable = result.retryable !== false;
    const exhausted = row.attempt_count >= row.max_attempts;
    const shouldRetry = retryable && !exhausted;
    const nextRetryAt = shouldRetry
      ? new Date(now.getTime() + this.backoffDelayMs(row.attempt_count))
      : null;
    const errorMessage = (result.error ?? 'Unknown mock delivery failure').slice(0, 500);

    const updated = await this.prisma.notificationOutbox.updateMany({
      where: {
        id: row.id,
        attemptCount: row.attempt_count,
        status: { in: ['PENDING', 'FAILED'] },
        // Do not overwrite a row already terminated by the final-attempt sweep.
        deadLetteredAt: null,
      },
      data: {
        status: 'FAILED',
        deliveryMode: result.mode,
        lastError: errorMessage,
        nextRetryAt,
        // Terminal failure (permanent error or attempt exhaustion) is marked
        // explicitly so the claim query never re-selects it.
        deadLetteredAt: shouldRetry ? null : now,
        lockedUntil: null,
        processingStartedAt: null,
      },
    });
    if (updated.count !== 1) {
      logEvent('warn', 'notification_worker_stale_completion', {
        notificationId: row.id,
        attemptCount: row.attempt_count,
      });
      return 'stale';
    }

    if (shouldRetry) {
      logEvent('warn', 'notification_delivery_retry_scheduled', {
        notificationId: row.id,
        eventType: row.event_type,
        channel: row.channel,
        attemptCount: row.attempt_count,
        maxAttempts: row.max_attempts,
        nextRetryAt: nextRetryAt?.toISOString() ?? null,
      });
      return 'failed';
    }

    // The schema has no DEAD_LETTER status, so terminal failure is represented as
    // FAILED with no next_retry_at plus a `dead_lettered_at` marker. The claim query
    // excludes marked rows, so an exhausted/permanent notification is never retried
    // again while remaining fully auditable.
    logEvent('warn', 'notification_dead_lettered', {
      notificationId: row.id,
      eventType: row.event_type,
      channel: row.channel,
      attemptCount: row.attempt_count,
      maxAttempts: row.max_attempts,
      retryable,
    });
    return 'dead_lettered';
  }

  private backoffDelayMs(attempt: number): number {
    const exponential = this.backoffBaseMs * 2 ** Math.max(0, attempt - 1);
    return Math.min(exponential, this.backoffMaxMs);
  }

  private async deliver(row: ClaimedNotificationRow): Promise<NotificationDeliveryResult> {
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeout = new Promise<NotificationDeliveryResult>((resolve) => {
        timer = setTimeout(() => {
          resolve({
            delivered: false,
            mode: this.adapter.mode,
            error: 'Notification delivery timed out',
            retryable: true,
          });
        }, this.deliveryTimeoutMs);
      });

      const delivery = this.adapter
        .send({
          channel: row.channel,
          eventType: row.event_type,
          recipientAccountId: row.recipient_account_id,
          resourceId: row.resource_id,
          correlationId: row.correlation_id,
          payload: row.payload,
        })
        .catch((err: unknown): NotificationDeliveryResult => ({
          delivered: false,
          mode: this.adapter.mode,
          error: err instanceof Error ? err.message : 'Notification adapter failure',
          retryable: true,
        }));

      return await Promise.race([delivery, timeout]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }
}
