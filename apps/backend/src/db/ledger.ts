import {
  type EntryDirection,
  type JournalType,
  type Prisma,
  type PrismaClient,
} from '@prisma/client';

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
 * Controlled atomic journal-posting helper.
 *
 * Inserts the journal and all ledger entries inside a single PostgreSQL ACID
 * transaction. Database-level CHECK constraints, BEFORE INSERT triggers, and
 * DEFERRABLE INITIALLY DEFERRED constraint triggers enforce currency matching,
 * minimum entry count (>= 2), and per-currency debit == credit balance at COMMIT.
 */
export async function postLedgerJournal(
  prisma: PrismaClient,
  input: PostJournalInput,
): Promise<{ journalId: string; entryCount: number }> {
  return prisma.$transaction(async (tx) => {
    const now = new Date();
    const journal = await tx.ledgerJournal.create({
      data: {
        referenceId: input.referenceId,
        journalType: input.journalType,
        status: 'POSTED',
        description: input.description,
        correlationId: input.correlationId,
        postedAt: now,
        ...(input.idempotencyKeyId !== undefined
          ? { idempotencyKeyId: input.idempotencyKeyId }
          : {}),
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

    if (input.reversalOfJournalId !== undefined) {
      await tx.ledgerJournal.update({
        where: { id: input.reversalOfJournalId },
        data: { status: 'REVERSED' },
      });
    }

    return { journalId: journal.id, entryCount: input.entries.length };
  });
}

/**
 * Computes an account's posted ledger balance and available balance (ledger minus active holds)
 * in integer minor units according to the account's normal balance direction.
 */
export async function getAccountBalances(
  prisma: PrismaClient,
  accountId: string,
): Promise<{
  ledgerBalanceMinor: bigint;
  activeHoldsMinor: bigint;
  availableBalanceMinor: bigint;
}> {
  const account = await prisma.financialAccount.findUniqueOrThrow({
    where: { id: accountId },
    select: { normalBalance: true },
  });

  const [debitAgg, creditAgg, holdAgg] = await Promise.all([
    prisma.ledgerEntry.aggregate({
      where: {
        accountId,
        direction: 'DEBIT',
        journal: { status: { in: ['POSTED', 'REVERSED'] } },
      },
      _sum: { amountMinor: true },
    }),
    prisma.ledgerEntry.aggregate({
      where: {
        accountId,
        direction: 'CREDIT',
        journal: { status: { in: ['POSTED', 'REVERSED'] } },
      },
      _sum: { amountMinor: true },
    }),
    prisma.accountHold.aggregate({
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
