import {
  type EntryDirection,
  type JournalType,
  type Prisma,
  type PrismaClient,
} from '@prisma/client';

export type LedgerDbClient = PrismaClient | Prisma.TransactionClient;

export interface JournalEntryInput {
  accountId: string;
  direction: EntryDirection;
  amountMinor: bigint;
  currencyCode: string;
}

export interface PostJournalInput {
  referenceId: string;
  journalType: JournalType;
  description: string;
  correlationId: string;
  idempotencyKeyId?: string;
  reversalOfJournalId?: string;
  metadata?: Prisma.InputJsonValue;
  entries: readonly JournalEntryInput[];
}

/**
 * Executes the strict DRAFT -> insert entries -> POSTED lifecycle using an existing
 * Prisma transaction client so higher-level workflows (such as transfers and reversals)
 * can compose atomic posting with row locks and transactional idempotency.
 */
export async function postLedgerJournalInTx(
  tx: Prisma.TransactionClient,
  input: PostJournalInput,
): Promise<{ journalId: string; entryCount: number; postedAt: Date }> {
  const now = new Date();

  const journal = await tx.ledgerJournal.create({
    data: {
      referenceId: input.referenceId,
      journalType: input.journalType,
      status: 'DRAFT',
      description: input.description,
      correlationId: input.correlationId,
      ...(input.idempotencyKeyId !== undefined ? { idempotencyKeyId: input.idempotencyKeyId } : {}),
      ...(input.reversalOfJournalId !== undefined
        ? { reversalOfJournalId: input.reversalOfJournalId }
        : {}),
      ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
    },
  });

  await tx.ledgerEntry.createMany({
    data: input.entries.map((entry, idx) => ({
      journalId: journal.id,
      accountId: entry.accountId,
      direction: entry.direction,
      amountMinor: entry.amountMinor,
      currencyCode: entry.currencyCode,
      lineNumber: idx + 1,
      postedAt: now,
    })),
  });

  await tx.ledgerJournal.update({
    where: { id: journal.id },
    data: {
      status: 'POSTED',
      postedAt: now,
    },
  });

  if (input.reversalOfJournalId !== undefined) {
    await tx.ledgerJournal.update({
      where: { id: input.reversalOfJournalId },
      data: { status: 'REVERSED' },
    });
  }

  return { journalId: journal.id, entryCount: input.entries.length, postedAt: now };
}

/**
 * Controlled atomic journal-posting helper wrapping `postLedgerJournalInTx` in a transaction.
 */
export async function postLedgerJournal(
  prisma: PrismaClient,
  input: PostJournalInput,
): Promise<{ journalId: string; entryCount: number }> {
  const result = await prisma.$transaction((tx) => postLedgerJournalInTx(tx, input), {
    maxWait: 10_000,
  });
  return { journalId: result.journalId, entryCount: result.entryCount };
}

/**
 * Computes an account's posted ledger balance and available balance (ledger minus active holds)
 * in integer minor units according to the account's normal balance direction.
 * Accepts either a PrismaClient or an active Prisma.TransactionClient.
 */
export async function getAccountBalances(
  db: LedgerDbClient,
  accountId: string,
): Promise<{
  ledgerBalanceMinor: bigint;
  activeHoldsMinor: bigint;
  availableBalanceMinor: bigint;
}> {
  const account = await db.financialAccount.findUniqueOrThrow({
    where: { id: accountId },
    select: { normalBalance: true },
  });

  const [debitAgg, creditAgg, holdAgg] = await Promise.all([
    db.ledgerEntry.aggregate({
      where: {
        accountId,
        direction: 'DEBIT',
        journal: { status: { in: ['POSTED', 'REVERSED'] } },
      },
      _sum: { amountMinor: true },
    }),
    db.ledgerEntry.aggregate({
      where: {
        accountId,
        direction: 'CREDIT',
        journal: { status: { in: ['POSTED', 'REVERSED'] } },
      },
      _sum: { amountMinor: true },
    }),
    db.accountHold.aggregate({
      where: {
        accountId,
        status: 'ACTIVE',
      },
      _sum: { amountMinor: true },
    }),
  ]);

  const totalDebits = debitAgg._sum.amountMinor ?? 0n;
  const totalCredits = creditAgg._sum.amountMinor ?? 0n;
  const activeHoldsMinor = holdAgg._sum.amountMinor ?? 0n;

  const ledgerBalanceMinor =
    account.normalBalance === 'CREDIT' ? totalCredits - totalDebits : totalDebits - totalCredits;

  return {
    ledgerBalanceMinor,
    activeHoldsMinor,
    availableBalanceMinor: ledgerBalanceMinor - activeHoldsMinor,
  };
}
