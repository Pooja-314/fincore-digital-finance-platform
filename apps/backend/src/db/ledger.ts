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
 * Enforces the strict DRAFT -> insert entries -> POSTED lifecycle inside a single
 * PostgreSQL ACID transaction:
 *   1. Creates the journal in DRAFT status.
 *   2. Inserts all ledger entries while the journal is DRAFT (validated by BEFORE INSERT trigger).
 *   3. Transitions the journal from DRAFT to POSTED with postedAt.
 *   4. At COMMIT, DEFERRABLE INITIALLY DEFERRED constraint triggers verify >= 2 entries
 *      and per-currency SUM(DEBIT) == SUM(CREDIT).
 *   5. Once POSTED (or REVERSED), all subsequent INSERT, UPDATE, and DELETE operations
 *      on that journal's entries are rejected at the database layer.
 */
export async function postLedgerJournal(
  prisma: PrismaClient,
  input: PostJournalInput,
): Promise<{ journalId: string; entryCount: number }> {
  return prisma.$transaction(async (tx) => {
    const now = new Date();

    // Step 1: Create journal in DRAFT status
    const journal = await tx.ledgerJournal.create({
      data: {
        referenceId: input.referenceId,
        journalType: input.journalType,
        status: 'DRAFT',
        description: input.description,
        correlationId: input.correlationId,
        ...(input.idempotencyKeyId !== undefined
          ? { idempotencyKeyId: input.idempotencyKeyId }
          : {}),
        ...(input.reversalOfJournalId !== undefined
          ? { reversalOfJournalId: input.reversalOfJournalId }
          : {}),
        ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
      },
    });

    // Step 2: Insert all ledger entries while journal is DRAFT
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

    // Step 3: Transition journal from DRAFT to POSTED (validated by deferred constraint trigger at COMMIT)
    await tx.ledgerJournal.update({
      where: { id: journal.id },
      data: {
        status: 'POSTED',
        postedAt: now,
      },
    });

    // If this is a reversal journal, transition the original journal POSTED -> REVERSED
    // without touching any of the original journal's posted entries.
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
