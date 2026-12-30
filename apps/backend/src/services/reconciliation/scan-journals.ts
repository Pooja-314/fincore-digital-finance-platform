import { ReconciliationIssueType } from '@prisma/client';
import { severityFor } from './discrepancies.js';
import { evaluateJournalIntegrity } from './journal-integrity.js';
import { type ScanContext } from './scan-context.js';

/** Ledger journals: posted balance and minimum-entry integrity. */
export async function scanJournals(
  context: ScanContext,
): Promise<{ examined: number; matched: number }> {
  const { tx, batchSize, collector } = context;
  let totalLedgerJournalsExamined = 0;
  const matchedRecords = 0;
  let journalCursor: string | undefined;
  for (;;) {
    const journals = await tx.ledgerJournal.findMany({
      ...(journalCursor !== undefined ? { where: { id: { gt: journalCursor } } } : {}),
      orderBy: { id: 'asc' },
      take: batchSize,
      select: {
        id: true,
        status: true,
        journalType: true,
        entries: {
          select: {
            accountId: true,
            direction: true,
            amountMinor: true,
            currencyCode: true,
          },
        },
      },
    });
    if (journals.length === 0) {
      break;
    }

    for (const journal of journals) {
      totalLedgerJournalsExamined += 1;
      if (journal.status !== 'POSTED' && journal.status !== 'REVERSED') {
        continue;
      }

      const integrity = evaluateJournalIntegrity(journal.entries);

      if (integrity.entryCount < 2) {
        collector.add({
          type: ReconciliationIssueType.JOURNAL_SHAPE_MISMATCH,
          severity: severityFor(ReconciliationIssueType.JOURNAL_SHAPE_MISMATCH),
          journalId: journal.id,
          details: `Posted journal ${journal.id} has fewer than two entries (${String(integrity.entryCount)})`,
          evidence: {
            journalType: journal.journalType,
            entryCount: integrity.entryCount,
          },
        });
      }

      for (const imbalance of integrity.unbalancedCurrencies) {
        collector.add({
          type: ReconciliationIssueType.LEDGER_BALANCE_MISMATCH,
          severity: severityFor(ReconciliationIssueType.LEDGER_BALANCE_MISMATCH),
          journalId: journal.id,
          details: `Posted journal ${journal.id} is unbalanced in ${imbalance.currencyCode}: debit ${imbalance.debitTotalMinor} vs credit ${imbalance.creditTotalMinor}`,
          evidence: {
            currencyCode: imbalance.currencyCode,
            debitTotalMinor: imbalance.debitTotalMinor,
            creditTotalMinor: imbalance.creditTotalMinor,
          },
        });
      }
    }

    const lastJournal = journals[journals.length - 1];
    journalCursor = lastJournal?.id;
    if (journals.length < batchSize || journalCursor === undefined) {
      break;
    }
  }

  return { examined: totalLedgerJournalsExamined, matched: matchedRecords };
}
