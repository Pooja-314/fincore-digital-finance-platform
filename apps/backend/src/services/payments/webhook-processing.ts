import { randomUUID } from 'node:crypto';
import { type PrismaClient } from '@prisma/client';
import { sha256Hex } from '../../lib/crypto.js';
import { AppError, ConflictError } from '../../lib/errors.js';
import { logEvent } from '../../lib/logger.js';
import {
  type VerifiedWebhookInput,
  type LockedPaymentRow,
  settleSucceededPayment,
  recordFailedPayment,
  recordCancelledPayment,
} from './webhook-settlement.js';

/**
 * Processes a verified webhook event transactionally with database-level deduplication,
 * payload-hash binding, row locking, amount/currency consistency checks, and atomic
 * double-entry ledger posting.
 */
export async function processVerifiedWebhookEvent(
  prisma: PrismaClient,
  input: VerifiedWebhookInput,
): Promise<{
  status: 'processed' | 'already_processed' | 'failed' | 'rejected';
  eventId: string;
  error?: string;
  errorCode?: string;
  /** True when the failure is not a business rejection and the provider should redeliver. */
  retryable?: boolean;
}> {
  const payloadHash = sha256Hex(input.rawBody.toString('utf8'));
  const eventAmountMinor = BigInt(input.payload.amountMinor);

  // Step 1: Durable claim/deduplication on (provider_name, external_event_id).
  // The stored payload hash is part of the identity: a retry may only resume when
  // the signed bytes are byte-for-byte identical; a mutated retry is rejected and audited.
  const claimed = await prisma.$transaction(async (tx) => {
    const now = new Date();
    const newId = randomUUID();

    const inserted = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO webhook_events (
        id, provider_name, external_event_id, event_type, provider_reference,
        amount_minor, currency_code, event_timestamp, payload_hash, payload,
        processing_status, attempt_count, created_at, updated_at
      )
      VALUES (
        ${newId}::uuid,
        ${input.providerName},
        ${input.payload.eventId},
        ${input.payload.eventType},
        ${input.payload.providerReference},
        ${eventAmountMinor},
        ${input.payload.currencyCode},
        ${input.eventTimestamp},
        ${payloadHash},
        ${JSON.stringify(input.payload)}::jsonb,
        'RECEIVED'::"WebhookProcessingStatus",
        1,
        ${now},
        ${now}
      )
      ON CONFLICT (provider_name, external_event_id) DO NOTHING
      RETURNING id
    `;

    if (inserted.length > 0) {
      return {
        kind: 'claimed' as const,
        webhookEventId: inserted[0]?.id ?? newId,
      };
    }

    const existingRows = await tx.$queryRaw<
      {
        id: string;
        processing_status: 'RECEIVED' | 'PROCESSED' | 'FAILED' | 'IGNORED';
        payload_hash: string;
      }[]
    >`
      SELECT id, processing_status, payload_hash
      FROM webhook_events
      WHERE provider_name = ${input.providerName}
        AND external_event_id = ${input.payload.eventId}
      FOR UPDATE
    `;
    const existing = existingRows[0];
    if (!existing) {
      throw new ConflictError('Webhook deduplication conflict', 'WEBHOOK_CONFLICT');
    }

    if (existing.payload_hash !== payloadHash) {
      await tx.auditEvent.create({
        data: {
          actorId: input.providerName,
          actorType: 'SYSTEM',
          action: 'WEBHOOK_PAYLOAD_MISMATCH',
          resourceType: 'WEBHOOK_EVENT',
          resourceId: existing.id,
          correlationId: input.correlationId,
          metadata: {
            externalEventId: input.payload.eventId,
            storedPayloadHash: existing.payload_hash,
            receivedPayloadHash: payloadHash,
          },
        },
      });
      return {
        kind: 'rejected' as const,
        webhookEventId: existing.id,
        storedPayloadHash: existing.payload_hash,
      };
    }

    if (existing.processing_status === 'PROCESSED' || existing.processing_status === 'IGNORED') {
      return { kind: 'already' as const, webhookEventId: existing.id };
    }

    // Identical retry of a previously FAILED (or still-RECEIVED) event: safe retry.
    await tx.webhookEvent.update({
      where: { id: existing.id },
      data: {
        processingStatus: 'RECEIVED',
        attemptCount: { increment: 1 },
        lastError: null,
      },
    });
    return { kind: 'claimed' as const, webhookEventId: existing.id };
  });

  if (claimed.kind === 'rejected') {
    return {
      status: 'rejected',
      eventId: input.payload.eventId,
      error: 'Webhook payload hash does not match the stored event snapshot',
      errorCode: 'WEBHOOK_PAYLOAD_MISMATCH',
    };
  }
  if (claimed.kind === 'already') {
    return { status: 'already_processed', eventId: input.payload.eventId };
  }

  // Step 2: Execute financial state transition & ledger posting in ONE transaction.
  try {
    await prisma.$transaction(async (tx) => {
      const whRows = await tx.$queryRaw<{ processing_status: string }[]>`
        SELECT processing_status FROM webhook_events
        WHERE id = ${claimed.webhookEventId}::uuid
        FOR UPDATE
      `;
      const webhookStatus = whRows[0]?.processing_status;
      if (webhookStatus === 'PROCESSED' || webhookStatus === 'IGNORED') {
        return;
      }

      if (input.injectProcessingFailure) {
        throw new Error('Simulated transient webhook processing error');
      }

      const paymentRows = await tx.$queryRaw<LockedPaymentRow[]>`
        SELECT id, reference_id, account_id, clearing_account_id,
               amount_minor, currency_code, status, journal_id
        FROM payments
        WHERE provider_name = ${input.providerName}
          AND provider_reference = ${input.payload.providerReference}
        FOR UPDATE
      `;

      const payment = paymentRows[0];
      if (!payment) {
        throw new AppError(
          422,
          'PAYMENT_NOT_FOUND_FOR_WEBHOOK',
          `No internal payment found for provider reference ${input.payload.providerReference}`,
        );
      }

      if (payment.amount_minor !== eventAmountMinor) {
        throw new AppError(
          422,
          'WEBHOOK_AMOUNT_MISMATCH',
          `Webhook amount (${eventAmountMinor.toString()}) does not match payment amount (${payment.amount_minor.toString()})`,
        );
      }
      if (payment.currency_code !== input.payload.currencyCode) {
        throw new AppError(
          422,
          'WEBHOOK_CURRENCY_MISMATCH',
          `Webhook currency (${input.payload.currencyCode}) does not match payment currency (${payment.currency_code})`,
        );
      }

      const now = new Date();

      const settlement = { tx, input, payment, now };
      if (input.payload.eventType === 'payment.succeeded') {
        await settleSucceededPayment(settlement);
      } else if (input.payload.eventType === 'payment.failed') {
        await recordFailedPayment(settlement);
      } else {
        await recordCancelledPayment(settlement);
      }

      await tx.webhookEvent.update({
        where: { id: claimed.webhookEventId },
        data: {
          paymentId: payment.id,
          processingStatus: 'PROCESSED',
          processedAt: now,
          lastError: null,
        },
      });
    });

    return { status: 'processed', eventId: input.payload.eventId };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Webhook processing failed';
    const errorCode = err instanceof AppError ? err.code : undefined;
    // Only a deliberate AppError is a verdict on the event itself. Anything else (lost
    // connection, timeout, deadlock) says nothing about the event and must be retried.
    let retryable = !(err instanceof AppError) || err.statusCode >= 500;
    try {
      await prisma.webhookEvent.update({
        where: { id: claimed.webhookEventId },
        data: {
          processingStatus: 'FAILED',
          lastError: message.slice(0, 500),
        },
      });
    } catch (persistErr) {
      // The outcome was not recorded, so the event stays resumable by redelivery.
      retryable = true;
      logEvent('error', 'webhook_failure_record_failed', {
        webhookEventId: claimed.webhookEventId,
        correlationId: input.correlationId,
        errorName: persistErr instanceof Error ? persistErr.name : 'UnknownError',
      });
    }
    if (retryable) {
      logEvent('error', 'webhook_processing_failed_retryable', {
        webhookEventId: claimed.webhookEventId,
        correlationId: input.correlationId,
        errorName: err instanceof Error ? err.name : 'UnknownError',
      });
    }
    return {
      status: 'failed',
      eventId: input.payload.eventId,
      error: message,
      retryable,
      ...(errorCode !== undefined ? { errorCode } : {}),
    };
  }
}
