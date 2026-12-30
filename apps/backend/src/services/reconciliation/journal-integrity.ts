import { type JournalIntegrityEntry, type JournalIntegrityResult } from './types.js';

/**
 * Pure classification helper for a posted journal. The database trigger prevents an
 * unbalanced posted journal from committing, so the imbalance branch is covered by
 * unit tests against this helper rather than by fabricating impossible rows.
 */
export function evaluateJournalIntegrity(
  entries: readonly JournalIntegrityEntry[],
): JournalIntegrityResult {
  const totals = new Map<string, { debit: bigint; credit: bigint }>();
  for (const entry of entries) {
    const current = totals.get(entry.currencyCode) ?? { debit: 0n, credit: 0n };
    if (entry.direction === 'DEBIT') {
      current.debit += entry.amountMinor;
    } else {
      current.credit += entry.amountMinor;
    }
    totals.set(entry.currencyCode, current);
  }

  const unbalancedCurrencies: JournalIntegrityResult['unbalancedCurrencies'] = [];
  for (const [currencyCode, currencyTotals] of totals.entries()) {
    if (currencyTotals.debit !== currencyTotals.credit) {
      unbalancedCurrencies.push({
        currencyCode,
        debitTotalMinor: currencyTotals.debit.toString(),
        creditTotalMinor: currencyTotals.credit.toString(),
      });
    }
  }

  return { entryCount: entries.length, unbalancedCurrencies };
}
