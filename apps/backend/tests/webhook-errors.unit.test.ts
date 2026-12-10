import { Prisma, type PrismaClient } from '@prisma/client';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config/env.js';
import { AppError } from '../src/lib/errors.js';
import { computeWebhookHmacSignature } from '../src/payments/provider.interface.js';

const WEBHOOK_SECRET = 'test_webhook_signing_secret_at_least_32_chars_errors';
const config = loadConfig({
  NODE_ENV: 'test',
  LOG_LEVEL: 'error',
  DATABASE_URL: 'postgresql://user:unused@127.0.0.1:1/fincore_test',
  JWT_ACCESS_SECRET: 'test_access_secret_32_characters_long_webhook_errors',
  JWT_REFRESH_SECRET: 'test_refresh_secret_32_characters_long_webhook_errors',
  PAYMENT_WEBHOOK_SECRET: WEBHOOK_SECRET,
});

const transaction = vi.fn();
const updateWebhookEvent = vi.fn();
const prisma = {
  $transaction: transaction,
  webhookEvent: { update: updateWebhookEvent },
} as unknown as PrismaClient;
const app = createApp({ prisma, config });

const INTERNAL_DETAIL = 'connection to 10.0.0.5 lost';
const claimed = { kind: 'claimed', webhookEventId: '11111111-1111-4111-8111-111111111111' };
const validPayload = {
  eventId: 'evt-unit-0001',
  eventType: 'payment.succeeded',
  providerReference: 'SBX-PAY-UNIT-0001',
  amountMinor: '1250',
  currencyCode: 'USD',
};

async function send(payload: unknown = validPayload): Promise<{ status: number; text: string }> {
  const rawBody = JSON.stringify(payload);
  const timestamp = Math.floor(Date.now() / 1000);
  return request(app)
    .post('/api/v1/webhooks/sandbox_mock')
    .set('Content-Type', 'application/json')
    .set('X-Webhook-Timestamp', String(timestamp))
    .set('X-Webhook-Signature', computeWebhookHmacSignature(WEBHOOK_SECRET, timestamp, rawBody))
    .send(rawBody);
}

function expectRetryable(response: { status: number; text: string }): void {
  expect(response.status).toBe(503);
  expect(response.text).toContain('WEBHOOK_PROCESSING_UNAVAILABLE');
  expect(response.text).not.toContain(INTERNAL_DETAIL);
}

describe('webhook error responses without a database', () => {
  beforeEach(() => {
    transaction.mockReset();
    updateWebhookEvent.mockReset().mockResolvedValue({});
  });

  it('returns 503 and records the failure when settlement fails unexpectedly', async () => {
    transaction.mockResolvedValueOnce(claimed).mockRejectedValueOnce(new Error(INTERNAL_DETAIL));
    expectRetryable(await send());
    expect(updateWebhookEvent).toHaveBeenCalledTimes(1);
  });

  it.each(['P2002', 'P2025', 'P2028'])(
    'returns 503 rather than a 4xx when the event cannot be stored (%s)',
    async (code) => {
      transaction.mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError(INTERNAL_DETAIL, { code, clientVersion: 'unit' }),
      );
      expectRetryable(await send());
    },
  );

  it('returns 503 when even the failure cannot be recorded', async () => {
    transaction
      .mockResolvedValueOnce(claimed)
      .mockRejectedValueOnce(new AppError(422, 'WEBHOOK_AMOUNT_MISMATCH', 'mismatch'));
    updateWebhookEvent.mockRejectedValueOnce(new Error(INTERNAL_DETAIL));
    expectRetryable(await send());
  });

  it.each([
    [422, 'WEBHOOK_AMOUNT_MISMATCH', 422],
    [422, 'PAYMENT_NOT_FOUND_FOR_WEBHOOK', 422],
    [409, 'PAYMENT_TERMINAL_STATE', 409],
  ])('keeps a %i %s business rejection as %i', async (statusCode, code, expected) => {
    transaction
      .mockResolvedValueOnce(claimed)
      .mockRejectedValueOnce(new AppError(statusCode, code, 'business rejection'));
    const response = await send();
    expect(response.status).toBe(expected);
    expect(response.text).toContain(code);
  });

  it('keeps 400 for an invalid body and 401 for a bad signature', async () => {
    expect((await send({ ...validPayload, amountMinor: '-1' })).status).toBe(400);
    await request(app)
      .post('/api/v1/webhooks/sandbox_mock')
      .set('X-Webhook-Timestamp', String(Math.floor(Date.now() / 1000)))
      .set('X-Webhook-Signature', '0'.repeat(64))
      .send(validPayload)
      .expect(401);
    expect(transaction).not.toHaveBeenCalled();
  });

  it('still returns 200 for processed and already processed events', async () => {
    transaction.mockResolvedValueOnce(claimed).mockResolvedValueOnce(undefined);
    expect((await send()).status).toBe(200);
    transaction.mockResolvedValueOnce({ ...claimed, kind: 'already' });
    expect((await send()).status).toBe(200);
  });
});
