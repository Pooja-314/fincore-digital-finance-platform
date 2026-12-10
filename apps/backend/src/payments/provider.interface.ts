import { createHmac, timingSafeEqual } from 'node:crypto';
import { UnauthorizedError, ValidationError } from '../lib/errors.js';

export interface ProviderInitiateRequest {
  /**
   * Stable, caller-supplied outbound idempotency key. FinCore persists this value
   * before invoking the provider and reuses it on every retry so the provider can
   * de-duplicate an at-least-once delivery attempt.
   */
  idempotencyKey: string;
  paymentReference: string;
  amountMinor: bigint;
  currencyCode: string;
  description: string;
  simulateFailure?: boolean | undefined;
}

export interface ProviderInitiateResponse {
  mode: 'MOCK_SANDBOX';
  providerName: string;
  accepted: boolean;
  providerReference: string | null;
  providerStatus: 'PENDING' | 'FAILED';
  failureReason?: string | undefined;
}

export interface ProviderStatusResponse {
  mode: 'MOCK_SANDBOX';
  providerName: string;
  providerReference: string;
  status: 'PENDING' | 'PROCESSING' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED';
}

export interface PaymentProviderAdapter {
  readonly providerName: string;
  readonly mode: 'MOCK_SANDBOX';
  initiatePayment(input: ProviderInitiateRequest): Promise<ProviderInitiateResponse>;
  getPaymentStatus(providerReference: string): Promise<ProviderStatusResponse>;
  cancelPayment(providerReference: string): Promise<{ cancelled: boolean }>;
  verifyWebhookSignature(params: {
    rawBody: Buffer;
    signatureHeader: string | undefined;
    timestampHeader: string | undefined;
    nowSeconds?: number | undefined;
  }): { eventTimestamp: Date };
}

/**
 * Generates an HMAC-SHA256 webhook signature over `${timestampSeconds}.${rawBodyUtf8}`.
 */
export function computeWebhookHmacSignature(
  secret: string,
  timestampSeconds: number,
  rawBody: Buffer | string,
): string {
  const payload = `${String(timestampSeconds)}.${typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8')}`;
  return createHmac('sha256', secret).update(payload, 'utf8').digest('hex');
}

/**
 * Deterministic sandbox/mock payment provider adapter (Assessment 08).
 * Clearly labeled MOCK_SANDBOX — never processes real funds or calls live payment rails.
 */
export class SandboxMockPaymentProvider implements PaymentProviderAdapter {
  public readonly providerName = 'sandbox_mock';
  public readonly mode = 'MOCK_SANDBOX' as const;
  private readonly webhookSecret: string;
  private readonly replayWindowSeconds: number;
  /**
   * Deterministic provider-side idempotency store for the sandbox adapter.
   * A real adapter would send `idempotencyKey` to the provider and rely on the
   * provider's own durability; this map demonstrates the same contract locally.
   */
  private readonly initiationCache = new Map<
    string,
    { requestFingerprint: string; response: ProviderInitiateResponse }
  >();

  public constructor(params: { webhookSecret: string; replayWindowSeconds: number }) {
    if (
      params.webhookSecret.length < 32 ||
      params.webhookSecret === 'sandbox_mock_webhook_signing_secret_0001' ||
      /replace[_-]?with|change[_-]?me|example|placeholder/i.test(params.webhookSecret)
    ) {
      // Never include the supplied value in this error.
      throw new Error('SandboxMockPaymentProvider requires a strong webhook signing secret');
    }
    this.webhookSecret = params.webhookSecret;
    this.replayWindowSeconds = params.replayWindowSeconds;
  }

  private static fingerprint(input: ProviderInitiateRequest): string {
    return JSON.stringify([
      input.paymentReference,
      input.amountMinor.toString(),
      input.currencyCode,
      input.description,
      Boolean(input.simulateFailure),
    ]);
  }

  public initiatePayment(input: ProviderInitiateRequest): Promise<ProviderInitiateResponse> {
    const fingerprint = SandboxMockPaymentProvider.fingerprint(input);
    const cached = this.initiationCache.get(input.idempotencyKey);
    if (cached) {
      if (cached.requestFingerprint !== fingerprint) {
        throw new ValidationError(
          'Provider idempotency key was reused with a different payment request',
        );
      }
      return Promise.resolve(cached.response);
    }

    const response: ProviderInitiateResponse =
      input.simulateFailure || input.description.includes('[SIMULATE_PROVIDER_FAILURE]')
        ? {
            mode: 'MOCK_SANDBOX',
            providerName: this.providerName,
            accepted: false,
            providerReference: null,
            providerStatus: 'FAILED',
            failureReason: 'Simulated sandbox provider decline',
          }
        : {
            mode: 'MOCK_SANDBOX',
            providerName: this.providerName,
            accepted: true,
            providerReference: `SBX-${input.paymentReference}`,
            providerStatus: 'PENDING',
          };

    this.initiationCache.set(input.idempotencyKey, { requestFingerprint: fingerprint, response });
    return Promise.resolve(response);
  }

  public getPaymentStatus(providerReference: string): Promise<ProviderStatusResponse> {
    return Promise.resolve({
      mode: 'MOCK_SANDBOX',
      providerName: this.providerName,
      providerReference,
      status: 'PENDING',
    });
  }

  public cancelPayment(_providerReference: string): Promise<{ cancelled: boolean }> {
    return Promise.resolve({ cancelled: true });
  }

  public verifyWebhookSignature(params: {
    rawBody: Buffer;
    signatureHeader: string | undefined;
    timestampHeader: string | undefined;
    nowSeconds?: number | undefined;
  }): { eventTimestamp: Date } {
    if (!params.timestampHeader || !/^\d{10}$/.test(params.timestampHeader.trim())) {
      throw new ValidationError('Missing or malformed X-Webhook-Timestamp header');
    }

    const timestampSeconds = Number(params.timestampHeader.trim());
    const nowSeconds = params.nowSeconds ?? Math.floor(Date.now() / 1000);
    if (Math.abs(nowSeconds - timestampSeconds) > this.replayWindowSeconds) {
      throw new ValidationError(
        `Webhook timestamp is outside the permitted ${String(this.replayWindowSeconds)}s replay window`,
      );
    }

    if (!params.signatureHeader) {
      throw new UnauthorizedError(
        'Missing X-Webhook-Signature header',
        'INVALID_WEBHOOK_SIGNATURE',
      );
    }

    const providedHex = params.signatureHeader.trim().replace(/^sha256=/i, '');
    if (!/^[a-fA-F0-9]{64}$/.test(providedHex)) {
      throw new UnauthorizedError('Invalid webhook signature format', 'INVALID_WEBHOOK_SIGNATURE');
    }

    const expectedHex = computeWebhookHmacSignature(
      this.webhookSecret,
      timestampSeconds,
      params.rawBody,
    );

    const providedBuf = Buffer.from(providedHex, 'hex');
    const expectedBuf = Buffer.from(expectedHex, 'hex');
    if (providedBuf.length !== expectedBuf.length || !timingSafeEqual(providedBuf, expectedBuf)) {
      throw new UnauthorizedError(
        'Webhook HMAC signature verification failed',
        'INVALID_WEBHOOK_SIGNATURE',
      );
    }

    return { eventTimestamp: new Date(timestampSeconds * 1000) };
  }
}
