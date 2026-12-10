import { randomUUID } from 'node:crypto';
import { type Request } from 'express';
import { type Prisma, type PrismaClient } from '@prisma/client';
import { getAccountBalances, postLedgerJournalInTx } from '../db/ledger.js';
import { hashRequestPayload } from '../lib/crypto.js';
import { AppError, ConflictError, NotFoundError, ValidationError } from '../lib/errors.js';
import { assertCustomerOwnershipOrPrivileged } from '../middleware/rbac.js';

type AuthContext = NonNullable<Request['auth']>;

const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

interface LockedAccountRow {
  id: string;
  customer_id: string | null;
  account_type: string;
  normal_balance: 'DEBIT' | 'CREDIT';
  currency_code: string;
  status: 'ACTIVE' | 'FROZEN' | 'CLOSED';
  allow_negative_balance: boolean;
}

interface ExistingIdempotencyRow {
  id: string;
  request_hash: string;
  status: 'IN_PROGRESS' | 'COMPLETED' | 'FAILED';
  response_status_code: number | null;
  response_body: Prisma.JsonValue;
}

export interface TransferResponseBody {
  data: {
    transfer: {
      id: string;
      referenceId: string;
      sourceAccountId: string;
      destinationAccountId: string;
      amountMinor: string;
      currencyCode: string;
      status: string;
      journalId: string;
      reversalJournalId: string | null;
      description: string;
      correlationId: string;
      createdAt: string;
    };
  };
}

export interface ExecuteTransferInput {
  auth: AuthContext;
  idempotencyKey: string;
  sourceAccountId: string;
  destinationAccountId: string;
  amountMinor: bigint;
  currencyCode: string;
  description: string;
  correlationId: string;
  /**
   * Optional test hook injected inside the ACID transaction right after journal posting
   * to verify complete database rollback on unexpected failures.
   */
  afterJournalPostedHook?: () => Promise<void>;
}

/**
 * Executes a concurrency-safe, transactionally idempotent double-entry transfer.
 *
 * All steps execute inside ONE PostgreSQL ACID transaction:
 *   1. Claims (scope, idempotencyKey) via INSERT ... ON CONFLICT DO NOTHING.
 *      If a concurrent transaction holds the same key, PostgreSQL blocks on the unique
 *      index until it commits or rolls back; on commit, the duplicate safely replays or
 *      returns 409 IDEMPOTENCY_CONFLICT on payload mismatch.
 *   2. Acquires FOR UPDATE locks on source & destination accounts in deterministic UUID
 *      order (ORDER BY id ASC) to prevent deadlocks and serialize concurrent debits.
 *   3. Validates account existence, ACTIVE status, currency match, caller ownership, and
 *      authoritative available balance INSIDE the lock.
 *   4. Posts the balanced double-entry journal via `postLedgerJournalInTx` (DRAFT -> POSTED),
 *      creates the `transfers` record, appends an `audit_events` record, and marks
 *      `idempotency_keys` COMPLETED with the exact response body atomically at COMMIT.
 */
export async function executeTransfer(
  prisma: PrismaClient,
  input: ExecuteTransferInput,
): Promise<{ statusCode: number; body: TransferResponseBody; replayed: boolean }> {
  if (input.sourceAccountId === input.destinationAccountId) {
    throw new ValidationError('Source and destination accounts must be different');
  }
  if (input.amountMinor <= 0n) {
    throw new ValidationError('Transfer amountMinor must be a strictly positive integer');
  }

  const scope = `user:${input.auth.userId}:POST:/api/v1/transfers`.slice(0, 120);
  const requestHash = hashRequestPayload({
    sourceAccountId: input.sourceAccountId,
    destinationAccountId: input.destinationAccountId,
    amountMinor: input.amountMinor.toString(),
    currencyCode: input.currencyCode,
    description: input.description,
  });

  return prisma.$transaction(
    async (tx) => {
      const now = new Date();
      const expiresAt = new Date(now.getTime() + IDEMPOTENCY_TTL_MS);
      const newIdemId = randomUUID();

      // Step 1: Transactional idempotency claim (atomic with ledger posting)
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
        NULL,
        ${expiresAt},
        ${now},
        ${now}
      )
      ON CONFLICT (scope, key) DO NOTHING
      RETURNING id
    `;

      if (inserted.length === 0) {
        const existingRows = await tx.$queryRaw<ExistingIdempotencyRow[]>`
        SELECT id, request_hash, status, response_status_code, response_body
        FROM idempotency_keys
        WHERE scope = ${scope} AND key = ${input.idempotencyKey}
        FOR SHARE
      `;
        const existing = existingRows[0];
        if (!existing) {
          throw new ConflictError('Idempotency conflict detected', 'IDEMPOTENCY_CONFLICT');
        }
        if (existing.request_hash !== requestHash) {
          throw new ConflictError(
            'Idempotency-Key was already used with a different transfer payload',
            'IDEMPOTENCY_CONFLICT',
          );
        }
        if (existing.status === 'COMPLETED' && existing.response_status_code !== null) {
          return {
            statusCode: existing.response_status_code,
            body: existing.response_body as unknown as TransferResponseBody,
            replayed: true,
          };
        }
        throw new ConflictError(
          'A transfer with this Idempotency-Key is currently in progress',
          'IDEMPOTENCY_IN_PROGRESS',
        );
      }

      const idempotencyKeyId = inserted[0]?.id ?? newIdemId;

      // Step 2: Deterministic row locking on both accounts (prevents deadlocks & double-spend)
      const [firstId, secondId] =
        input.sourceAccountId < input.destinationAccountId
          ? [input.sourceAccountId, input.destinationAccountId]
          : [input.destinationAccountId, input.sourceAccountId];

      const lockedAccounts = await tx.$queryRaw<LockedAccountRow[]>`
      SELECT id, customer_id, account_type, normal_balance, currency_code, status, allow_negative_balance
      FROM financial_accounts
      WHERE id IN (${firstId}::uuid, ${secondId}::uuid)
      ORDER BY id ASC
      FOR UPDATE
    `;

      const source = lockedAccounts.find((a) => a.id === input.sourceAccountId);
      const destination = lockedAccounts.find((a) => a.id === input.destinationAccountId);

      if (!source) {
        throw new NotFoundError('Source financial account not found');
      }
      if (!destination) {
        throw new NotFoundError('Destination financial account not found');
      }

      // Ownership check (customers can only debit their own source account)
      assertCustomerOwnershipOrPrivileged(input.auth, source.customer_id);

      if (source.status !== 'ACTIVE') {
        throw new AppError(
          422,
          'ACCOUNT_NOT_ACTIVE',
          `Source account is ${source.status} and cannot initiate transfers`,
        );
      }
      if (destination.status !== 'ACTIVE') {
        throw new AppError(
          422,
          'ACCOUNT_NOT_ACTIVE',
          `Destination account is ${destination.status} and cannot receive transfers`,
        );
      }
      if (source.currency_code !== input.currencyCode) {
        throw new AppError(
          422,
          'CURRENCY_MISMATCH',
          'Transfer currency does not match source account currency',
        );
      }
      if (destination.currency_code !== input.currencyCode) {
        throw new AppError(
          422,
          'CURRENCY_MISMATCH',
          'Transfer currency does not match destination account currency',
        );
      }

      // Step 3: Authoritative available-balance validation INSIDE the FOR UPDATE lock
      const sourceBalances = await getAccountBalances(tx, source.id);
      if (
        !source.allow_negative_balance &&
        sourceBalances.availableBalanceMinor < input.amountMinor
      ) {
        throw new AppError(
          422,
          'INSUFFICIENT_FUNDS',
          'Insufficient available balance for transfer',
        );
      }

      // Step 4: Atomic double-entry posting via Milestone 1 ledger helper
      const referenceId = `TRF-${randomUUID().slice(0, 12).toUpperCase()}`;
      const posted = await postLedgerJournalInTx(tx, {
        referenceId: `JRN-${referenceId}`,
        idempotencyKeyId,
        journalType: 'TRANSFER',
        description: input.description,
        correlationId: input.correlationId,
        entries: [
          {
            accountId: source.id,
            direction: 'DEBIT',
            amountMinor: input.amountMinor,
            currencyCode: input.currencyCode,
          },
          {
            accountId: destination.id,
            direction: 'CREDIT',
            amountMinor: input.amountMinor,
            currencyCode: input.currencyCode,
          },
        ],
      });

      if (input.afterJournalPostedHook) {
        await input.afterJournalPostedHook();
      }

      const transfer = await tx.transfer.create({
        data: {
          referenceId,
          idempotencyKeyId,
          sourceAccountId: source.id,
          destinationAccountId: destination.id,
          amountMinor: input.amountMinor,
          currencyCode: input.currencyCode,
          status: 'COMPLETED',
          journalId: posted.journalId,
          initiatedByUserId: input.auth.userId,
          description: input.description,
          correlationId: input.correlationId,
        },
      });

      await tx.auditEvent.create({
        data: {
          actorId: input.auth.userId,
          actorType: input.auth.role === 'CUSTOMER' ? 'CUSTOMER' : 'OPERATOR',
          action: 'TRANSFER_COMPLETED',
          resourceType: 'TRANSFER',
          resourceId: transfer.id,
          correlationId: input.correlationId,
          metadata: {
            referenceId: transfer.referenceId,
            journalId: posted.journalId,
            amountMinor: transfer.amountMinor.toString(),
            currencyCode: transfer.currencyCode,
          },
        },
      });

      const responseBody: TransferResponseBody = {
        data: {
          transfer: {
            id: transfer.id,
            referenceId: transfer.referenceId,
            sourceAccountId: transfer.sourceAccountId,
            destinationAccountId: transfer.destinationAccountId,
            amountMinor: transfer.amountMinor.toString(),
            currencyCode: transfer.currencyCode,
            status: transfer.status,
            journalId: transfer.journalId,
            reversalJournalId: transfer.reversalJournalId,
            description: transfer.description,
            correlationId: transfer.correlationId,
            createdAt: transfer.createdAt.toISOString(),
          },
        },
      };

      // Persist idempotency completion atomically inside the SAME database transaction
      await tx.idempotencyKey.update({
        where: { id: idempotencyKeyId },
        data: {
          status: 'COMPLETED',
          responseStatusCode: 201,
          responseBody: responseBody as unknown as Prisma.InputJsonValue,
        },
      });

      return { statusCode: 201, body: responseBody, replayed: false };
    },
    { maxWait: 10_000 },
  );
}

/**
 * Reverses a COMPLETED transfer atomically by posting a compensating REVERSAL journal
 * (never modifying historical posted entries) and transitioning both journal and transfer
 * to REVERSED inside a single PostgreSQL transaction.
 *
 * Reversal Balance Policy:
 * - Locks both accounts in deterministic ID order (ORDER BY id ASC FOR UPDATE).
 * - Recalculates the recipient (destination) account's authoritative available balance
 *   inside the transaction (ledger balance minus active holds).
 * - If destination.allow_negative_balance is false and availableBalanceMinor < amountMinor,
 *   rejects the reversal with 422 INSUFFICIENT_REVERSAL_FUNDS and rolls back cleanly.
 * - If an optional `idempotencyKey` is provided, claims/replays/conflicts transactionally
 *   inside the same database transaction scoped to the authenticated admin and transfer.
 */
export async function reverseTransfer(
  prisma: PrismaClient,
  input: {
    auth: AuthContext;
    transferId: string;
    reason: string;
    correlationId: string;
    idempotencyKey?: string | undefined;
  },
): Promise<{ body: TransferResponseBody; replayed: boolean }> {
  const scope =
    `user:${input.auth.userId}:POST:/api/v1/transfers/${input.transferId}/reverse`.slice(0, 120);
  const requestHash = hashRequestPayload({
    transferId: input.transferId,
    reason: input.reason,
  });

  return prisma.$transaction(
    async (tx) => {
      let idempotencyKeyId: string | undefined;

      if (input.idempotencyKey !== undefined) {
        const now = new Date();
        const expiresAt = new Date(now.getTime() + IDEMPOTENCY_TTL_MS);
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
          NULL,
          ${expiresAt},
          ${now},
          ${now}
        )
        ON CONFLICT (scope, key) DO NOTHING
        RETURNING id
      `;

        if (inserted.length === 0) {
          const existingRows = await tx.$queryRaw<ExistingIdempotencyRow[]>`
          SELECT id, request_hash, status, response_status_code, response_body
          FROM idempotency_keys
          WHERE scope = ${scope} AND key = ${input.idempotencyKey}
          FOR SHARE
        `;
          const existingIdem = existingRows[0];
          if (!existingIdem) {
            throw new ConflictError('Idempotency conflict detected', 'IDEMPOTENCY_CONFLICT');
          }
          if (existingIdem.request_hash !== requestHash) {
            throw new ConflictError(
              'Idempotency-Key was already used with a different reversal payload',
              'IDEMPOTENCY_CONFLICT',
            );
          }
          if (existingIdem.status === 'COMPLETED' && existingIdem.response_status_code !== null) {
            return {
              body: existingIdem.response_body as unknown as TransferResponseBody,
              replayed: true,
            };
          }
          throw new ConflictError(
            'A reversal with this Idempotency-Key is currently in progress',
            'IDEMPOTENCY_IN_PROGRESS',
          );
        }

        idempotencyKeyId = inserted[0]?.id ?? newIdemId;
      }

      const rows = await tx.$queryRaw<
        {
          id: string;
          reference_id: string;
          source_account_id: string;
          destination_account_id: string;
          amount_minor: bigint;
          currency_code: string;
          status: 'PENDING' | 'COMPLETED' | 'FAILED' | 'REVERSED';
          journal_id: string;
          description: string;
        }[]
      >`
      SELECT id, reference_id, source_account_id, destination_account_id,
             amount_minor, currency_code, status, journal_id, description
      FROM transfers
      WHERE id = ${input.transferId}::uuid
      FOR UPDATE
    `;

      const existing = rows[0];
      if (!existing) {
        throw new NotFoundError('Transfer not found');
      }
      if (existing.status === 'REVERSED') {
        throw new ConflictError('Transfer has already been reversed', 'TRANSFER_ALREADY_REVERSED');
      }
      if (existing.status !== 'COMPLETED') {
        throw new AppError(
          422,
          'TRANSFER_NOT_REVERSIBLE',
          `Transfer in status ${existing.status} cannot be reversed`,
        );
      }

      // Lock both accounts in deterministic order before checking balance & posting reversal
      const [firstId, secondId] =
        existing.source_account_id < existing.destination_account_id
          ? [existing.source_account_id, existing.destination_account_id]
          : [existing.destination_account_id, existing.source_account_id];

      const lockedAccounts = await tx.$queryRaw<
        { id: string; status: 'ACTIVE' | 'FROZEN' | 'CLOSED'; allow_negative_balance: boolean }[]
      >`
      SELECT id, status, allow_negative_balance
      FROM financial_accounts
      WHERE id IN (${firstId}::uuid, ${secondId}::uuid)
      ORDER BY id ASC
      FOR UPDATE
    `;

      const destinationAccount = lockedAccounts.find(
        (a) => a.id === existing.destination_account_id,
      );
      if (!destinationAccount) {
        throw new NotFoundError('Recipient financial account not found');
      }

      // Authoritative available-balance verification on the recipient account inside the lock
      const destBalances = await getAccountBalances(tx, destinationAccount.id);
      if (
        !destinationAccount.allow_negative_balance &&
        destBalances.availableBalanceMinor < existing.amount_minor
      ) {
        throw new AppError(
          422,
          'INSUFFICIENT_REVERSAL_FUNDS',
          'Recipient account has insufficient available balance to cover transfer reversal',
        );
      }

      const reversalPosted = await postLedgerJournalInTx(tx, {
        referenceId: `REV-${existing.reference_id}`,
        journalType: 'REVERSAL',
        reversalOfJournalId: existing.journal_id,
        description: `Reversal of ${existing.reference_id}: ${input.reason}`,
        correlationId: input.correlationId,
        ...(idempotencyKeyId !== undefined ? { idempotencyKeyId } : {}),
        entries: [
          {
            accountId: existing.destination_account_id,
            direction: 'DEBIT',
            amountMinor: existing.amount_minor,
            currencyCode: existing.currency_code,
          },
          {
            accountId: existing.source_account_id,
            direction: 'CREDIT',
            amountMinor: existing.amount_minor,
            currencyCode: existing.currency_code,
          },
        ],
      });

      const updated = await tx.transfer.update({
        where: { id: existing.id },
        data: {
          status: 'REVERSED',
          reversalJournalId: reversalPosted.journalId,
        },
      });

      await tx.auditEvent.create({
        data: {
          actorId: input.auth.userId,
          actorType: 'OPERATOR',
          action: 'TRANSFER_REVERSED',
          resourceType: 'TRANSFER',
          resourceId: updated.id,
          correlationId: input.correlationId,
          metadata: {
            originalJournalId: existing.journal_id,
            reversalJournalId: reversalPosted.journalId,
            reason: input.reason,
          },
        },
      });

      const responseBody: TransferResponseBody = {
        data: {
          transfer: {
            id: updated.id,
            referenceId: updated.referenceId,
            sourceAccountId: updated.sourceAccountId,
            destinationAccountId: updated.destinationAccountId,
            amountMinor: updated.amountMinor.toString(),
            currencyCode: updated.currencyCode,
            status: updated.status,
            journalId: updated.journalId,
            reversalJournalId: updated.reversalJournalId,
            description: updated.description,
            correlationId: updated.correlationId,
            createdAt: updated.createdAt.toISOString(),
          },
        },
      };

      if (idempotencyKeyId !== undefined) {
        await tx.idempotencyKey.update({
          where: { id: idempotencyKeyId },
          data: {
            status: 'COMPLETED',
            responseStatusCode: 200,
            responseBody: responseBody as unknown as Prisma.InputJsonValue,
          },
        });
      }

      return { body: responseBody, replayed: false };
    },
    { maxWait: 10_000 },
  );
}
