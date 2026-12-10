import { Router, type Request, type Response } from 'express';
import { type PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { asyncHandler } from '../lib/async-handler.js';
import { AppError, NotFoundError, ValidationError } from '../lib/errors.js';
import { logEvent } from '../lib/logger.js';
import { type PaymentProviderAdapter } from '../payments/provider.interface.js';
import { processVerifiedWebhookEvent } from '../services/payment.service.js';

const webhookBodySchema = z
  .object({
    eventId: z.string().min(4).max(160),
    eventType: z.enum(['payment.succeeded', 'payment.failed', 'payment.cancelled']),
    providerReference: z.string().min(4).max(160),
    amountMinor: z.string().regex(/^[1-9]\d{0,17}$/),
    currencyCode: z.string().regex(/^[A-Z]{3}$/),
    failureReason: z.string().max(500).optional(),
  })
  .strict();

/** 5xx tells the provider to redeliver; internal error details are never exposed. */
function sendRetryableFailure(req: Request, res: Response, eventId: string): void {
  res.status(503).json({
    error: {
      code: 'WEBHOOK_PROCESSING_UNAVAILABLE',
      message: 'Webhook event could not be processed right now; retry delivery',
      correlationId: req.correlationId,
    },
    data: { eventId, status: 'failed' },
  });
}

export function createWebhooksRouter(
  prisma: PrismaClient,
  providers: Map<string, PaymentProviderAdapter>,
): Router {
  const router = Router();

  // Unauthenticated at the user level, but strictly protected by HMAC-SHA256
  // signature verification over the raw request body + timestamp replay window.
  router.post(
    '/:provider',
    asyncHandler(async (req, res) => {
      const providerName = req.params.provider;
      const adapter = providerName ? providers.get(providerName) : undefined;
      if (!adapter) {
        throw new NotFoundError('Unknown payment webhook provider');
      }

      if (!req.rawBody) {
        throw new ValidationError(
          'Raw webhook request body is required for signature verification',
        );
      }

      const { eventTimestamp } = adapter.verifyWebhookSignature({
        rawBody: req.rawBody,
        signatureHeader: req.header('x-webhook-signature'),
        timestampHeader: req.header('x-webhook-timestamp'),
      });

      const payload = webhookBodySchema.parse(req.body);
      let outcome: Awaited<ReturnType<typeof processVerifiedWebhookEvent>>;
      try {
        outcome = await processVerifiedWebhookEvent(prisma, {
          providerName: adapter.providerName,
          rawBody: req.rawBody,
          eventTimestamp,
          payload,
          correlationId: req.correlationId,
        });
      } catch (err) {
        if (err instanceof AppError) {
          throw err;
        }
        // Handled here because the shared error handler maps some database errors to 4xx,
        // which would tell the provider to stop retrying a verified event.
        logEvent('error', 'webhook_processing_unavailable', {
          correlationId: req.correlationId,
          errorName: err instanceof Error ? err.name : 'UnknownError',
        });
        sendRetryableFailure(req, res, payload.eventId);
        return;
      }

      if (outcome.status === 'rejected') {
        res.status(409).json({
          error: {
            code: 'WEBHOOK_PAYLOAD_MISMATCH',
            message: 'Webhook event ID was already recorded with a different signed payload',
            correlationId: req.correlationId,
          },
          data: { eventId: outcome.eventId, status: outcome.status },
        });
        return;
      }

      if (outcome.status === 'failed' && outcome.retryable === true) {
        sendRetryableFailure(req, res, outcome.eventId);
        return;
      }

      if (outcome.status === 'failed') {
        const conflict =
          outcome.errorCode === 'PAYMENT_TERMINAL_STATE' ||
          outcome.errorCode === 'PAYMENT_ALREADY_SUCCEEDED';
        res.status(conflict ? 409 : 422).json({
          error: {
            code: outcome.errorCode ?? 'WEBHOOK_PROCESSING_FAILED',
            message: 'Verified webhook event could not be applied to financial state',
            correlationId: req.correlationId,
          },
          data: { eventId: outcome.eventId, status: outcome.status },
        });
        return;
      }

      res.status(200).json({ data: outcome });
    }),
  );

  return router;
}
