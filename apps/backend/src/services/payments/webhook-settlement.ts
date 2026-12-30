import { type Prisma } from '@prisma/client';
import { postLedgerJournalInTx } from '../../db/ledger.js';
import { AppError, NotFoundError } from '../../lib/errors.js';
import { enqueueNotificationInTx } from '../../notifications/notification.service.js';

export interface WebhookPayload {
  eventId: string;
  eventType: 'payment.succeeded' | 'payment.failed' | 'payment.cancelled';
  providerReference: string;
  amountMinor: string;
  currencyCode: string;
  failureReason?: string | undefined;
}

export interface VerifiedWebhookInput {
  providerName: string;
  rawBody: Buffer;
  eventTimestamp: Date;
  payload: WebhookPayload;
  correlationId: string;
  injectProcessingFailure?: boolean | undefined;
}

export interface LockedPaymentRow {
  id: string;
  reference_id: string;
  account_id: string;
  clearing_account_id: string;
  amount_minor: bigint;
  currency_code: string;
  status: 'CREATED' | 'PENDING' | 'PROCESSING' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED';
  journal_id: string | null;
}

/** Everything a state change needs; runs inside the webhook transaction with the payment row locked. */
interface SettlementContext {
  tx: Prisma.TransactionClient;
  input: VerifiedWebhookInput;
  payment: LockedPaymentRow;
  now: Date;
}

interface LockedSettlementAccount {
  id: string;
  account_type: string;
  currency_code: string;
  status: 'ACTIVE' | 'FROZEN' | 'CLOSED';
}

/** Posts the ledger journal and marks the payment SUCCEEDED, in one transaction. */
export async function settleSucceededPayment({
  tx,
  input,
  payment,
  now,
}: SettlementContext): Promise<void> {
  // Idempotent guard: if payment already succeeded, the caller links the webhook without re-posting.
  if (payment.status === 'SUCCEEDED' && payment.journal_id !== null) {
    return;
  }
  if (payment.status === 'FAILED' || payment.status === 'CANCELLED') {
    throw new AppError(
      409,
      'PAYMENT_TERMINAL_STATE',
      `Payment is already ${payment.status} and cannot transition to SUCCEEDED`,
    );
  }

  // Lock and RE-VALIDATE both accounts inside the settlement transaction.
  const [firstId, secondId] =
    payment.clearing_account_id < payment.account_id
      ? [payment.clearing_account_id, payment.account_id]
      : [payment.account_id, payment.clearing_account_id];

  const lockedAccounts = await tx.$queryRaw<LockedSettlementAccount[]>`
    SELECT id, account_type, currency_code, status
    FROM financial_accounts
    WHERE id IN (${firstId}::uuid, ${secondId}::uuid)
    ORDER BY id ASC
    FOR UPDATE
  `;
  const targetAccount = lockedAccounts.find((account) => account.id === payment.account_id);
  const clearingAccount = lockedAccounts.find(
    (account) => account.id === payment.clearing_account_id,
  );
  if (!targetAccount) {
    throw new NotFoundError('Payment target account not found during settlement');
  }
  if (!clearingAccount) {
    throw new NotFoundError('Payment clearing account not found during settlement');
  }
  if (targetAccount.status !== 'ACTIVE') {
    throw new AppError(
      422,
      'ACCOUNT_NOT_ACTIVE',
      `Payment target account is ${targetAccount.status} and cannot be credited`,
    );
  }
  if (clearingAccount.status !== 'ACTIVE') {
    throw new AppError(
      422,
      'ACCOUNT_NOT_ACTIVE',
      `Payment clearing account is ${clearingAccount.status} and cannot be debited`,
    );
  }
  if (targetAccount.currency_code !== payment.currency_code) {
    throw new AppError(
      422,
      'CURRENCY_MISMATCH',
      'Payment target account currency no longer matches the payment',
    );
  }
  if (clearingAccount.currency_code !== payment.currency_code) {
    throw new AppError(
      422,
      'CURRENCY_MISMATCH',
      'Payment clearing account currency no longer matches the payment',
    );
  }
  if (!['SYSTEM_CLEARING', 'SYSTEM_TREASURY'].includes(clearingAccount.account_type)) {
    throw new AppError(
      422,
      'INVALID_CLEARING_ACCOUNT',
      'Payment clearing account is not a system clearing or treasury account',
    );
  }

  const posted = await postLedgerJournalInTx(tx, {
    referenceId: `JRN-${payment.reference_id}`,
    journalType: 'DEPOSIT',
    description: `Sandbox payment settlement ${payment.reference_id}`,
    correlationId: input.correlationId,
    entries: [
      {
        accountId: payment.clearing_account_id,
        direction: 'DEBIT',
        amountMinor: payment.amount_minor,
        currencyCode: payment.currency_code,
      },
      {
        accountId: payment.account_id,
        direction: 'CREDIT',
        amountMinor: payment.amount_minor,
        currencyCode: payment.currency_code,
      },
    ],
  });

  await tx.payment.update({
    where: { id: payment.id },
    data: {
      status: 'SUCCEEDED',
      journalId: posted.journalId,
      succeededAt: now,
    },
  });

  await enqueueNotificationInTx(tx, {
    deduplicationKey: `PAYMENT_SUCCEEDED:${payment.id}:EMAIL`,
    eventType: 'PAYMENT_SUCCEEDED',
    channel: 'EMAIL',
    recipientAccountId: payment.account_id,
    resourceType: 'PAYMENT',
    resourceId: payment.id,
    payload: {
      paymentReference: payment.reference_id,
      amountMinor: payment.amount_minor.toString(),
      currencyCode: payment.currency_code,
      status: 'SUCCEEDED',
    },
    correlationId: input.correlationId,
  });

  await tx.auditEvent.create({
    data: {
      actorId: input.providerName,
      actorType: 'SYSTEM',
      action: 'PAYMENT_SETTLED_VIA_WEBHOOK',
      resourceType: 'PAYMENT',
      resourceId: payment.id,
      correlationId: input.correlationId,
      metadata: {
        externalEventId: input.payload.eventId,
        journalId: posted.journalId,
        amountMinor: payment.amount_minor.toString(),
        currencyCode: payment.currency_code,
      },
    },
  });
}

/** Marks the payment FAILED. A second failure event only adds an audit record. */
export async function recordFailedPayment({
  tx,
  input,
  payment,
  now,
}: SettlementContext): Promise<void> {
  if (payment.status === 'SUCCEEDED' || payment.status === 'CANCELLED') {
    throw new AppError(
      409,
      'PAYMENT_TERMINAL_STATE',
      `Payment is already ${payment.status} and cannot transition to FAILED`,
    );
  }
  if (payment.status !== 'FAILED') {
    await tx.payment.update({
      where: { id: payment.id },
      data: {
        status: 'FAILED',
        failureReason: input.payload.failureReason ?? 'Provider reported payment failure',
        failedAt: now,
      },
    });

    await enqueueNotificationInTx(tx, {
      deduplicationKey: `PAYMENT_FAILED:${payment.id}:EMAIL`,
      eventType: 'PAYMENT_FAILED',
      channel: 'EMAIL',
      recipientAccountId: payment.account_id,
      resourceType: 'PAYMENT',
      resourceId: payment.id,
      payload: {
        paymentReference: payment.reference_id,
        amountMinor: payment.amount_minor.toString(),
        currencyCode: payment.currency_code,
        status: 'FAILED',
      },
      correlationId: input.correlationId,
    });
  }

  await tx.auditEvent.create({
    data: {
      actorId: input.providerName,
      actorType: 'SYSTEM',
      action: 'PAYMENT_FAILED_VIA_WEBHOOK',
      resourceType: 'PAYMENT',
      resourceId: payment.id,
      correlationId: input.correlationId,
      metadata: {
        externalEventId: input.payload.eventId,
        previousStatus: payment.status,
        failureReason: input.payload.failureReason ?? null,
      },
    },
  });
}

/** Marks the payment CANCELLED. A second cancellation only adds an audit record. */
export async function recordCancelledPayment({
  tx,
  input,
  payment,
  now,
}: SettlementContext): Promise<void> {
  if (payment.status === 'SUCCEEDED' || payment.status === 'FAILED') {
    throw new AppError(
      409,
      'PAYMENT_TERMINAL_STATE',
      `Payment is already ${payment.status} and cannot transition to CANCELLED`,
    );
  }
  if (payment.status !== 'CANCELLED') {
    await tx.payment.update({
      where: { id: payment.id },
      data: {
        status: 'CANCELLED',
        cancelledAt: now,
      },
    });
  }

  await tx.auditEvent.create({
    data: {
      actorId: input.providerName,
      actorType: 'SYSTEM',
      action: 'PAYMENT_CANCELLED_VIA_WEBHOOK',
      resourceType: 'PAYMENT',
      resourceId: payment.id,
      correlationId: input.correlationId,
      metadata: {
        externalEventId: input.payload.eventId,
        previousStatus: payment.status,
      },
    },
  });
}
