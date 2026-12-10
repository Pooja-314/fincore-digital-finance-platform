import { type NotificationChannel, type NotificationEventType, type Prisma } from '@prisma/client';
import { logEvent } from '../lib/logger.js';

/**
 * Provider-independent notification delivery contract.
 *
 * Delivery is at-least-once: the durable outbox may retry a notification after a
 * crash or timeout. Only a real provider that durably honours an idempotency key
 * could make it effectively exactly-once. The bundled adapter is MOCK-only and does
 * not contact any external service.
 */
export interface NotificationDeliveryResult {
  delivered: boolean;
  /** Label persisted in `notification_outbox.delivery_mode`, e.g. `MOCK`. */
  mode: string;
  error?: string | undefined;
  /**
   * Whether a failed delivery may be retried. Defaults to true. A permanent failure
   * is moved straight to terminal FAILED with no further retry.
   */
  retryable?: boolean | undefined;
}

export interface NotificationAdapter {
  readonly mode: string;
  send(params: {
    channel: NotificationChannel;
    eventType: NotificationEventType;
    recipientAccountId: string;
    resourceId: string;
    correlationId: string;
    payload: Prisma.JsonValue;
  }): Promise<NotificationDeliveryResult>;
}

/**
 * Deterministic MOCK email/SMS delivery adapter.
 *
 * Clearly identified as MOCK — it never sends real messages, never uses credentials,
 * and deliberately avoids logging recipient identifiers or notification payloads.
 */
export class MockNotificationAdapter implements NotificationAdapter {
  public readonly mode = 'MOCK' as const;
  private failRemaining: number;
  private readonly permanentFailure: boolean;

  public constructor(options: { failFirstAttempts?: number; permanentFailure?: boolean } = {}) {
    this.failRemaining = options.failFirstAttempts ?? 0;
    this.permanentFailure = options.permanentFailure ?? false;
  }

  public send(params: {
    channel: NotificationChannel;
    eventType: NotificationEventType;
    recipientAccountId: string;
    resourceId: string;
    correlationId: string;
    payload: Prisma.JsonValue;
  }): Promise<NotificationDeliveryResult> {
    if (this.permanentFailure) {
      return Promise.resolve({
        delivered: false,
        mode: 'MOCK',
        error: 'Simulated permanent mock notification transport failure',
        retryable: false,
      });
    }

    if (this.failRemaining > 0) {
      this.failRemaining -= 1;
      return Promise.resolve({
        delivered: false,
        mode: 'MOCK',
        error: 'Simulated transient mock notification transport failure',
        retryable: true,
      });
    }

    // Intentionally log only non-sensitive routing metadata.
    logEvent('info', 'mock_notification_dispatched', {
      mode: 'MOCK',
      channel: params.channel,
      eventType: params.eventType,
      resourceId: params.resourceId,
    });

    return Promise.resolve({ delivered: true, mode: 'MOCK' });
  }
}
