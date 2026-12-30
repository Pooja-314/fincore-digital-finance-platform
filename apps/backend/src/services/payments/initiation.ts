import { randomUUID } from 'node:crypto';
import { type Request } from 'express';
import { Prisma, type PrismaClient, type Payment as PrismaPayment } from '@prisma/client';
import { hashRequestPayload } from '../../lib/crypto.js';
import { AppError, ConflictError, NotFoundError, ValidationError } from '../../lib/errors.js';
import { assertCustomerOwnershipOrPrivileged } from '../../middleware/rbac.js';
import { enqueueNotificationInTx } from '../../notifications/notification.service.js';
import {
  type PaymentProviderAdapter,
  type ProviderInitiateResponse,
} from '../../payments/provider.interface.js';

type AuthContext = NonNullable<Request['auth']>;

const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
const IDEMPOTENCY_LOCK_MS = 30 * 1000;
const TERMINAL_PAYMENT_STATUSES = new Set(['SUCCEEDED', 'FAILED', 'CANCELLED']);

export interface PublicPayment {
  id: string;
  referenceId: string;
  accountId: string;
  providerName: string;
  providerMode: 'MOCK_SANDBOX';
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

export interface PaymentResponseBody {
  data: {
    payment: PublicPayment;
  };
}

interface ExistingIdempotencyRow {
  id: string;
  request_hash: string;
  status: 'IN_PROGRESS' | 'COMPLETED' | 'FAILED';
  response_status_code: number | null;
  response_body: Prisma.JsonValue;
  locked_until: Date | null;
}

interface LockedAccountRow {
  id: string;
  customer_id: string | null;
  account_type: string;
  currency_code: string;
  status: 'ACTIVE' | 'FROZEN' | 'CLOSED';
}

type IdempotencyClaim =
  | { kind: 'replay'; statusCode: number; body: PaymentResponseBody }
  | { kind: 'proceed'; idempotencyKeyId: string; payment: PrismaPayment };

function toPublicPayment(payment: PrismaPayment): PublicPayment {
  return {
    id: payment.id,
    referenceId: payment.referenceId,
    accountId: payment.accountId,
    providerName: payment.providerName,
    providerMode: 'MOCK_SANDBOX',
    providerReference: payment.providerReference,
    amountMinor: payment.amountMinor.toString(),
    currencyCode: payment.currencyCode,
    status: payment.status,
    journalId: payment.journalId,
    failureReason: payment.failureReason,
    description: payment.description,
    correlationId: payment.correlationId,
    createdAt: payment.createdAt.toISOString(),
  };
}

function responseForPayment(payment: PrismaPayment): {
  statusCode: number;
  body: PaymentResponseBody;
} {
  return {
    statusCode: payment.status === 'FAILED' || payment.status === 'CANCELLED' ? 422 : 201,
    body: { data: { payment: toPublicPayment(payment) } },
  };
}

/**
 * Resolves and locks the target wallet and clearing/treasury account INSIDE the
 * caller's transaction, then re-validates ownership, status and currency after the
 * row locks are held. This removes the previous TOCTOU window between validation
 * and payment creation.
 */
async function lockAndValidateAccounts(
  tx: Prisma.TransactionClient,
  auth: AuthContext,
  input: { accountId: string; currencyCode: string },
): Promise<{ targetAccountId: string; clearingAccountId: string }> {
  const target = await tx.financialAccount.findUnique({
    where: { id: input.accountId },
    select: { id: true, customerId: true, currencyCode: true, status: true },
  });
  if (!target) {
    throw new NotFoundError('Target financial account not found');
  }
  assertCustomerOwnershipOrPrivileged(auth, target.customerId);

  if (target.status !== 'ACTIVE') {
    throw new AppError(
      422,
      'ACCOUNT_NOT_ACTIVE',
      `Account is ${target.status} and cannot receive payments`,
    );
  }
  if (target.currencyCode !== input.currencyCode) {
    throw new AppError(
      422,
      'CURRENCY_MISMATCH',
      'Payment currency does not match account currency',
    );
  }

  const clearing = await tx.financialAccount.findFirst({
    where: {
      accountType: { in: ['SYSTEM_CLEARING', 'SYSTEM_TREASURY'] },
      currencyCode: input.currencyCode,
      status: 'ACTIVE',
    },
    orderBy: { accountType: 'asc' },
    select: { id: true },
  });
  if (!clearing) {
    throw new AppError(
      422,
      'CLEARING_ACCOUNT_UNAVAILABLE',
      `No active system clearing account configured for currency ${input.currencyCode}`,
    );
  }

  const [firstId, secondId] =
    target.id < clearing.id ? [target.id, clearing.id] : [clearing.id, target.id];
  const locked = await tx.$queryRaw<LockedAccountRow[]>`
    SELECT id, customer_id, account_type, currency_code, status
    FROM financial_accounts
    WHERE id IN (${firstId}::uuid, ${secondId}::uuid)
    ORDER BY id ASC
    FOR UPDATE
  `;
  const lockedTarget = locked.find((account) => account.id === target.id);
  const lockedClearing = locked.find((account) => account.id === clearing.id);
  if (!lockedTarget) {
    throw new NotFoundError('Target financial account not found');
  }
  if (!lockedClearing) {
    throw new NotFoundError('System clearing account not found');
  }

  assertCustomerOwnershipOrPrivileged(auth, lockedTarget.customer_id);
  if (lockedTarget.status !== 'ACTIVE') {
    throw new AppError(
      422,
      'ACCOUNT_NOT_ACTIVE',
      `Account is ${lockedTarget.status} and cannot receive payments`,
    );
  }
  if (lockedClearing.status !== 'ACTIVE') {
    throw new AppError(
      422,
      'CLEARING_ACCOUNT_UNAVAILABLE',
      `System clearing account is ${lockedClearing.status}`,
    );
  }
  if (lockedTarget.currency_code !== input.currencyCode) {
    throw new AppError(
      422,
      'CURRENCY_MISMATCH',
      'Payment currency does not match account currency',
    );
  }
  if (lockedClearing.currency_code !== input.currencyCode) {
    throw new AppError(
      422,
      'CURRENCY_MISMATCH',
      'Payment currency does not match clearing account currency',
    );
  }
  if (!['SYSTEM_CLEARING', 'SYSTEM_TREASURY'].includes(lockedClearing.account_type)) {
    throw new AppError(
      422,
      'INVALID_CLEARING_ACCOUNT',
      'Selected clearing account is not a system clearing or treasury account',
    );
  }

  return { targetAccountId: lockedTarget.id, clearingAccountId: lockedClearing.id };
}

async function createPaymentRecord(
  tx: Prisma.TransactionClient,
  input: {
    idempotencyKeyId: string;
    targetAccountId: string;
    clearingAccountId: string;
    initiatedByUserId: string;
    providerName: string;
    amountMinor: bigint;
    currencyCode: string;
    description: string;
    correlationId: string;
  },
): Promise<PrismaPayment> {
  return tx.payment.create({
    data: {
      referenceId: `PAY-${randomUUID().slice(0, 12).toUpperCase()}`,
      idempotencyKeyId: input.idempotencyKeyId,
      accountId: input.targetAccountId,
      clearingAccountId: input.clearingAccountId,
      initiatedByUserId: input.initiatedByUserId,
      providerName: input.providerName,
      // The durable CREATED row is the outbound idempotency anchor. Its referenceId
      // is persisted before the provider call and reused on every retry.
      providerReference: null,
      amountMinor: input.amountMinor,
      currencyCode: input.currencyCode,
      status: 'CREATED',
      description: input.description,
      correlationId: input.correlationId,
    },
  });
}

async function markInitiationFailed(prisma: PrismaClient, idempotencyKeyId: string): Promise<void> {
  try {
    await prisma.idempotencyKey.updateMany({
      where: { id: idempotencyKeyId, status: 'IN_PROGRESS' },
      data: { status: 'FAILED', lockedUntil: null },
    });
  } catch {
    // Best-effort recovery marker. The durable CREATED payment row still allows
    // a later retry to resume safely with the same provider idempotency key.
  }
}

async function applyProviderResult(
  tx: Prisma.TransactionClient,
  current: PrismaPayment,
  providerRes: ProviderInitiateResponse,
  now: Date,
): Promise<PrismaPayment> {
  if (TERMINAL_PAYMENT_STATUSES.has(current.status)) {
    return current;
  }

  if (
    current.providerReference !== null &&
    providerRes.providerReference !== null &&
    current.providerReference !== providerRes.providerReference
  ) {
    throw new ConflictError(
      'Provider returned a different reference for the same idempotent payment',
      'PROVIDER_REFERENCE_CONFLICT',
    );
  }

  const nextStatus = providerRes.accepted
    ? current.status === 'PROCESSING'
      ? 'PROCESSING'
      : 'PENDING'
    : 'FAILED';

  return tx.payment.update({
    where: { id: current.id },
    data: {
      status: nextStatus,
      providerReference: current.providerReference ?? providerRes.providerReference,
      failureReason: providerRes.accepted
        ? null
        : (providerRes.failureReason ?? 'Sandbox provider declined the payment'),
      failedAt: providerRes.accepted ? null : now,
    },
  });
}

/**
 * Initiates a sandbox/mock payment using a durable two-phase design:
 *
 * Phase 1 (database transaction): claim the Idempotency-Key and persist a CREATED
 * payment row with its stable `referenceId`. Concurrent duplicates see the claim
 * and return 409 without calling the provider.
 *
 * Phase 2 (external provider call): call the provider with the persisted
 * `referenceId` as the outbound idempotency key. Delivery is at-least-once; the
 * provider is responsible for de-duplicating repeated calls with the same key.
 *
 * Phase 3 (database transaction): lock the idempotency key + payment row, apply the
 * provider result, enqueue notification/audit, and persist the replayable response.
 *
 * A crash/failure after the provider accepts but before Phase 3 leaves the CREATED
 * row and IN_PROGRESS/FAILED key in place. A later retry resumes with the same
 * referenceId, so no duplicate external payment is created.
 *
 * Provider initiation NEVER settles the ledger. Ledger posting occurs exclusively
 * when a signed, verified provider webhook confirms `payment.succeeded`.
 */
export async function initiatePayment(
  prisma: PrismaClient,
  provider: PaymentProviderAdapter,
  input: {
    auth: AuthContext;
    idempotencyKey: string;
    accountId: string;
    amountMinor: bigint;
    currencyCode: string;
    description: string;
    correlationId: string;
    simulateFailure?: boolean | undefined;
    /** Test-only override for the recovery-lock duration. */
    idempotencyLockMs?: number | undefined;
    /** Test-only hook executed after the provider accepts and before persistence. */
    afterProviderInitiatedHook?: (() => Promise<void>) | undefined;
  },
): Promise<{ statusCode: number; body: PaymentResponseBody; replayed: boolean }> {
  if (input.amountMinor <= 0n) {
    throw new ValidationError('Payment amountMinor must be a strictly positive integer');
  }

  const scope = `user:${input.auth.userId}:POST:/api/v1/payments`.slice(0, 120);
  const requestHash = hashRequestPayload({
    accountId: input.accountId,
    amountMinor: input.amountMinor.toString(),
    currencyCode: input.currencyCode,
    description: input.description,
    providerName: provider.providerName,
    simulateFailure: Boolean(input.simulateFailure),
  });

  const claim = await prisma.$transaction(async (tx): Promise<IdempotencyClaim> => {
    const now = new Date();
    const expiresAt = new Date(now.getTime() + IDEMPOTENCY_TTL_MS);
    const lockMs = input.idempotencyLockMs ?? IDEMPOTENCY_LOCK_MS;
    const lockedUntil = new Date(now.getTime() + lockMs);
    const newIdemId = randomUUID();

    const inserted = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO idempotency_keys (
        id, scope, key, request_hash, status, locked_until, expires_at, created_at, updated_at
      )
      VALUES (
        ${newIdemId}::uuid,
        ${scope},
        ${input.idempotencyKey},
        ${requestHash},
        'IN_PROGRESS'::"IdempotencyStatus",
        ${lockedUntil},
        ${expiresAt},
        ${now},
        ${now}
      )
      ON CONFLICT (scope, key) DO NOTHING
      RETURNING id
    `;

    if (inserted.length > 0) {
      const idempotencyKeyId = inserted[0]?.id ?? newIdemId;
      const accounts = await lockAndValidateAccounts(tx, input.auth, {
        accountId: input.accountId,
        currencyCode: input.currencyCode,
      });
      const payment = await createPaymentRecord(tx, {
        idempotencyKeyId,
        targetAccountId: accounts.targetAccountId,
        clearingAccountId: accounts.clearingAccountId,
        initiatedByUserId: input.auth.userId,
        providerName: provider.providerName,
        amountMinor: input.amountMinor,
        currencyCode: input.currencyCode,
        description: input.description,
        correlationId: input.correlationId,
      });
      return { kind: 'proceed', idempotencyKeyId, payment };
    }

    const existingRows = await tx.$queryRaw<ExistingIdempotencyRow[]>`
      SELECT id, request_hash, status, response_status_code, response_body, locked_until
      FROM idempotency_keys
      WHERE scope = ${scope} AND key = ${input.idempotencyKey}
      FOR UPDATE
    `;
    const existing = existingRows[0];
    if (!existing) {
      throw new ConflictError('Idempotency conflict detected', 'IDEMPOTENCY_CONFLICT');
    }
    if (existing.request_hash !== requestHash) {
      throw new ConflictError(
        'Idempotency-Key was already used with a different payment payload',
        'IDEMPOTENCY_CONFLICT',
      );
    }
    if (existing.status === 'COMPLETED' && existing.response_status_code !== null) {
      return {
        kind: 'replay',
        statusCode: existing.response_status_code,
        body: existing.response_body as unknown as PaymentResponseBody,
      };
    }

    const isExpiredInProgress =
      existing.status === 'IN_PROGRESS' &&
      (existing.locked_until === null || existing.locked_until.getTime() <= now.getTime());
    const isRetryableFailed = existing.status === 'FAILED';
    if (!isExpiredInProgress && !isRetryableFailed) {
      throw new ConflictError(
        'A payment with this Idempotency-Key is currently in progress',
        'IDEMPOTENCY_IN_PROGRESS',
      );
    }

    // Atomic reclaim so only one caller can recover a stale/failed initiation.
    const reclaimed = await tx.idempotencyKey.updateMany({
      where: {
        id: existing.id,
        status: existing.status,
        ...(isExpiredInProgress ? { lockedUntil: existing.locked_until } : {}),
      },
      data: {
        status: 'IN_PROGRESS',
        lockedUntil,
        expiresAt,
        responseStatusCode: null,
        responseBody: Prisma.DbNull,
      },
    });
    if (reclaimed.count !== 1) {
      throw new ConflictError(
        'A payment with this Idempotency-Key is currently in progress',
        'IDEMPOTENCY_IN_PROGRESS',
      );
    }

    let payment = await tx.payment.findUnique({
      where: { idempotencyKeyId: existing.id },
    });
    if (!payment) {
      // Defensive recovery for a key persisted without its payment anchor.
      const accounts = await lockAndValidateAccounts(tx, input.auth, {
        accountId: input.accountId,
        currencyCode: input.currencyCode,
      });
      payment = await createPaymentRecord(tx, {
        idempotencyKeyId: existing.id,
        targetAccountId: accounts.targetAccountId,
        clearingAccountId: accounts.clearingAccountId,
        initiatedByUserId: input.auth.userId,
        providerName: provider.providerName,
        amountMinor: input.amountMinor,
        currencyCode: input.currencyCode,
        description: input.description,
        correlationId: input.correlationId,
      });
    }

    return { kind: 'proceed', idempotencyKeyId: existing.id, payment };
  });

  if (claim.kind === 'replay') {
    return { statusCode: claim.statusCode, body: claim.body, replayed: true };
  }

  const { idempotencyKeyId, payment } = claim;

  // A payment that already has a provider reference (or is terminal) does not need
  // another external call; this is a response-recovery path after a database failure.
  const shouldCallProvider =
    !TERMINAL_PAYMENT_STATUSES.has(payment.status) &&
    (payment.status === 'CREATED' || payment.providerReference === null);

  let providerRes: ProviderInitiateResponse | undefined;
  if (shouldCallProvider) {
    try {
      providerRes = await provider.initiatePayment({
        idempotencyKey: payment.referenceId,
        paymentReference: payment.referenceId,
        amountMinor: payment.amountMinor,
        currencyCode: payment.currencyCode,
        description: payment.description,
        simulateFailure: input.simulateFailure,
      });
      if (input.afterProviderInitiatedHook) {
        await input.afterProviderInitiatedHook();
      }
    } catch (err) {
      await markInitiationFailed(prisma, idempotencyKeyId);
      throw err;
    }
  }

  try {
    return await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`
        SELECT id FROM payments WHERE id = ${payment.id}::uuid FOR UPDATE
      `;

      const idemRows = await tx.$queryRaw<ExistingIdempotencyRow[]>`
        SELECT id, request_hash, status, response_status_code, response_body, locked_until
        FROM idempotency_keys
        WHERE id = ${idempotencyKeyId}::uuid
        FOR UPDATE
      `;
      const idem = idemRows[0];
      if (idem?.status === 'COMPLETED' && idem.response_status_code !== null) {
        return {
          statusCode: idem.response_status_code,
          body: idem.response_body as unknown as PaymentResponseBody,
          replayed: true,
        };
      }

      let current = await tx.payment.findUniqueOrThrow({ where: { id: payment.id } });
      if (providerRes) {
        current = await applyProviderResult(tx, current, providerRes, new Date());
      }

      const accepted =
        current.status === 'PENDING' ||
        current.status === 'PROCESSING' ||
        current.status === 'SUCCEEDED';
      const eventType = accepted ? 'PAYMENT_INITIATED' : 'PAYMENT_FAILED';

      await enqueueNotificationInTx(tx, {
        deduplicationKey: `${eventType}:${current.id}:EMAIL`,
        eventType,
        channel: 'EMAIL',
        recipientAccountId: current.accountId,
        resourceType: 'PAYMENT',
        resourceId: current.id,
        payload: {
          paymentReference: current.referenceId,
          amountMinor: current.amountMinor.toString(),
          currencyCode: current.currencyCode,
          status: current.status,
        },
        correlationId: input.correlationId,
      });

      await tx.auditEvent.create({
        data: {
          actorId: input.auth.userId,
          actorType: input.auth.role === 'CUSTOMER' ? 'CUSTOMER' : 'OPERATOR',
          action: accepted ? 'PAYMENT_INITIATED' : 'PAYMENT_INITIATION_FAILED',
          resourceType: 'PAYMENT',
          resourceId: current.id,
          correlationId: input.correlationId,
          metadata: {
            providerName: current.providerName,
            providerReference: current.providerReference,
            amountMinor: current.amountMinor.toString(),
            currencyCode: current.currencyCode,
            status: current.status,
            recoveredResponse: providerRes === undefined,
          },
        },
      });

      const result = responseForPayment(current);
      await tx.idempotencyKey.update({
        where: { id: idempotencyKeyId },
        data: {
          status: 'COMPLETED',
          responseStatusCode: result.statusCode,
          responseBody: result.body as unknown as Prisma.InputJsonValue,
          lockedUntil: null,
        },
      });

      return { statusCode: result.statusCode, body: result.body, replayed: false };
    });
  } catch (err) {
    await markInitiationFailed(prisma, idempotencyKeyId);
    throw err;
  }
}
