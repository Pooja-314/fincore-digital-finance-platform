import { ReconciliationIssueType } from '@prisma/client';
import { severityFor } from './discrepancies.js';
import { type ScanContext } from './scan-context.js';

/** Payments: terminal state, posted journal linkage and settlement shape. */
export async function scanPayments(
  context: ScanContext,
): Promise<{ examined: number; matched: number }> {
  const { tx, batchSize, collector } = context;
  let totalPaymentsExamined = 0;
  let matchedRecords = 0;
  let paymentCursor: string | undefined;
  for (;;) {
    const payments = await tx.payment.findMany({
      ...(paymentCursor !== undefined ? { where: { id: { gt: paymentCursor } } } : {}),
      orderBy: { id: 'asc' },
      take: batchSize,
      include: {
        journal: {
          include: { entries: true },
        },
      },
    });
    if (payments.length === 0) {
      break;
    }

    for (const payment of payments) {
      totalPaymentsExamined += 1;
      const findingsBefore = collector.totalFindings;

      if (payment.status === 'SUCCEEDED') {
        if (payment.providerReference === null) {
          collector.add({
            type: ReconciliationIssueType.INCOMPLETE_TERMINAL_PAYMENT,
            severity: severityFor(ReconciliationIssueType.INCOMPLETE_TERMINAL_PAYMENT),
            paymentId: payment.id,
            accountId: payment.accountId,
            journalId: payment.journalId,
            providerReference: null,
            details: `Payment ${payment.referenceId} is SUCCEEDED without a provider reference`,
            evidence: { referenceId: payment.referenceId, status: payment.status },
          });
        }
        if (payment.succeededAt === null) {
          collector.add({
            type: ReconciliationIssueType.INCOMPLETE_TERMINAL_PAYMENT,
            severity: severityFor(ReconciliationIssueType.INCOMPLETE_TERMINAL_PAYMENT),
            paymentId: payment.id,
            accountId: payment.accountId,
            journalId: payment.journalId,
            providerReference: payment.providerReference,
            details: `Payment ${payment.referenceId} is SUCCEEDED without succeeded_at`,
            evidence: { referenceId: payment.referenceId, status: payment.status },
          });
        }

        const journal = payment.journal;
        if (payment.journalId === null || journal?.status !== 'POSTED') {
          collector.add({
            type: ReconciliationIssueType.MISSING_LEDGER_POSTING,
            severity: severityFor(ReconciliationIssueType.MISSING_LEDGER_POSTING),
            paymentId: payment.id,
            accountId: payment.accountId,
            journalId: payment.journalId,
            providerReference: payment.providerReference,
            details:
              payment.journalId === null
                ? `Payment ${payment.referenceId} is SUCCEEDED but has no ledger journal`
                : `Payment ${payment.referenceId} journal ${payment.journalId} is not POSTED`,
            evidence: {
              referenceId: payment.referenceId,
              journalStatus: journal?.status ?? null,
            },
          });
        } else {
          if (journal.journalType !== 'DEPOSIT') {
            collector.add({
              type: ReconciliationIssueType.JOURNAL_SHAPE_MISMATCH,
              severity: severityFor(ReconciliationIssueType.JOURNAL_SHAPE_MISMATCH),
              paymentId: payment.id,
              accountId: payment.accountId,
              journalId: journal.id,
              providerReference: payment.providerReference,
              details: `Payment ${payment.referenceId} journal ${journal.id} has unexpected type ${journal.journalType}`,
              evidence: {
                referenceId: payment.referenceId,
                journalType: journal.journalType,
                expectedJournalType: 'DEPOSIT',
              },
            });
          }
          if (journal.entries.length !== 2) {
            collector.add({
              type: ReconciliationIssueType.JOURNAL_SHAPE_MISMATCH,
              severity: severityFor(ReconciliationIssueType.JOURNAL_SHAPE_MISMATCH),
              paymentId: payment.id,
              accountId: payment.accountId,
              journalId: journal.id,
              providerReference: payment.providerReference,
              details: `Payment ${payment.referenceId} settlement journal ${journal.id} has ${String(journal.entries.length)} entries; expected 2`,
              evidence: {
                referenceId: payment.referenceId,
                entryCount: journal.entries.length,
              },
            });
          }

          const credits = journal.entries.filter(
            (entry) => entry.accountId === payment.accountId && entry.direction === 'CREDIT',
          );
          if (credits.length === 0) {
            collector.add({
              type: ReconciliationIssueType.MISSING_LEDGER_POSTING,
              severity: severityFor(ReconciliationIssueType.MISSING_LEDGER_POSTING),
              paymentId: payment.id,
              accountId: payment.accountId,
              journalId: journal.id,
              providerReference: payment.providerReference,
              details: `Payment ${payment.referenceId} journal ${journal.id} has no wallet CREDIT for account ${payment.accountId}`,
              evidence: {
                referenceId: payment.referenceId,
                expectedCreditAccountId: payment.accountId,
              },
            });
          } else if (credits.length > 1) {
            collector.add({
              type: ReconciliationIssueType.JOURNAL_SHAPE_MISMATCH,
              severity: severityFor(ReconciliationIssueType.JOURNAL_SHAPE_MISMATCH),
              paymentId: payment.id,
              accountId: payment.accountId,
              journalId: journal.id,
              providerReference: payment.providerReference,
              details: `Payment ${payment.referenceId} journal ${journal.id} has ${String(credits.length)} wallet CREDIT entries; expected 1`,
              evidence: {
                referenceId: payment.referenceId,
                creditEntryCount: credits.length,
              },
            });
          } else {
            const credit = credits[0];
            if (credit !== undefined) {
              if (credit.amountMinor !== payment.amountMinor) {
                collector.add({
                  type: ReconciliationIssueType.AMOUNT_MISMATCH,
                  severity: severityFor(ReconciliationIssueType.AMOUNT_MISMATCH),
                  paymentId: payment.id,
                  accountId: payment.accountId,
                  journalId: journal.id,
                  providerReference: payment.providerReference,
                  details: `Payment amount (${payment.amountMinor.toString()}) differs from wallet credit (${credit.amountMinor.toString()})`,
                  evidence: {
                    referenceId: payment.referenceId,
                    paymentAmountMinor: payment.amountMinor.toString(),
                    creditAmountMinor: credit.amountMinor.toString(),
                  },
                });
              }
              if (credit.currencyCode !== payment.currencyCode) {
                collector.add({
                  type: ReconciliationIssueType.CURRENCY_MISMATCH,
                  severity: severityFor(ReconciliationIssueType.CURRENCY_MISMATCH),
                  paymentId: payment.id,
                  accountId: payment.accountId,
                  journalId: journal.id,
                  providerReference: payment.providerReference,
                  details: `Payment currency (${payment.currencyCode}) differs from wallet credit currency (${credit.currencyCode})`,
                  evidence: {
                    referenceId: payment.referenceId,
                    paymentCurrency: payment.currencyCode,
                    creditCurrency: credit.currencyCode,
                  },
                });
              }
            }
          }

          const debits = journal.entries.filter(
            (entry) => entry.accountId === payment.clearingAccountId && entry.direction === 'DEBIT',
          );
          if (debits.length === 0) {
            collector.add({
              type: ReconciliationIssueType.MISSING_LEDGER_POSTING,
              severity: severityFor(ReconciliationIssueType.MISSING_LEDGER_POSTING),
              paymentId: payment.id,
              accountId: payment.clearingAccountId,
              journalId: journal.id,
              providerReference: payment.providerReference,
              details: `Payment ${payment.referenceId} journal ${journal.id} has no clearing-account DEBIT for account ${payment.clearingAccountId}`,
              evidence: {
                referenceId: payment.referenceId,
                expectedDebitAccountId: payment.clearingAccountId,
              },
            });
          } else if (debits.length > 1) {
            collector.add({
              type: ReconciliationIssueType.JOURNAL_SHAPE_MISMATCH,
              severity: severityFor(ReconciliationIssueType.JOURNAL_SHAPE_MISMATCH),
              paymentId: payment.id,
              accountId: payment.clearingAccountId,
              journalId: journal.id,
              providerReference: payment.providerReference,
              details: `Payment ${payment.referenceId} journal ${journal.id} has ${String(debits.length)} clearing-account DEBIT entries; expected 1`,
              evidence: {
                referenceId: payment.referenceId,
                debitEntryCount: debits.length,
              },
            });
          } else {
            const debit = debits[0];
            if (debit !== undefined) {
              if (debit.amountMinor !== payment.amountMinor) {
                collector.add({
                  type: ReconciliationIssueType.AMOUNT_MISMATCH,
                  severity: severityFor(ReconciliationIssueType.AMOUNT_MISMATCH),
                  paymentId: payment.id,
                  accountId: payment.clearingAccountId,
                  journalId: journal.id,
                  providerReference: payment.providerReference,
                  details: `Payment amount (${payment.amountMinor.toString()}) differs from clearing debit (${debit.amountMinor.toString()})`,
                  evidence: {
                    referenceId: payment.referenceId,
                    paymentAmountMinor: payment.amountMinor.toString(),
                    debitAmountMinor: debit.amountMinor.toString(),
                  },
                });
              }
              if (debit.currencyCode !== payment.currencyCode) {
                collector.add({
                  type: ReconciliationIssueType.CURRENCY_MISMATCH,
                  severity: severityFor(ReconciliationIssueType.CURRENCY_MISMATCH),
                  paymentId: payment.id,
                  accountId: payment.clearingAccountId,
                  journalId: journal.id,
                  providerReference: payment.providerReference,
                  details: `Payment currency (${payment.currencyCode}) differs from clearing debit currency (${debit.currencyCode})`,
                  evidence: {
                    referenceId: payment.referenceId,
                    paymentCurrency: payment.currencyCode,
                    debitCurrency: debit.currencyCode,
                  },
                });
              }
            }
          }
        }
      } else if (payment.status === 'FAILED') {
        collector.add({
          type: ReconciliationIssueType.FAILED_OR_INCOMPLETE_PROCESSING,
          severity: severityFor(ReconciliationIssueType.FAILED_OR_INCOMPLETE_PROCESSING),
          paymentId: payment.id,
          accountId: payment.accountId,
          journalId: payment.journalId,
          providerReference: payment.providerReference,
          details: `Payment ${payment.referenceId} ended in FAILED status (${(payment.failureReason ?? 'no reason').slice(0, 200)})`,
          evidence: {
            referenceId: payment.referenceId,
            status: payment.status,
            failedAt: payment.failedAt?.toISOString() ?? null,
          },
        });
        if (payment.failedAt === null) {
          collector.add({
            type: ReconciliationIssueType.INCOMPLETE_TERMINAL_PAYMENT,
            severity: severityFor(ReconciliationIssueType.INCOMPLETE_TERMINAL_PAYMENT),
            paymentId: payment.id,
            accountId: payment.accountId,
            journalId: payment.journalId,
            providerReference: payment.providerReference,
            details: `Payment ${payment.referenceId} is FAILED without failed_at`,
            evidence: { referenceId: payment.referenceId, status: payment.status },
          });
        }
      } else if (payment.status === 'CANCELLED' && payment.cancelledAt === null) {
        collector.add({
          type: ReconciliationIssueType.INCOMPLETE_TERMINAL_PAYMENT,
          severity: severityFor(ReconciliationIssueType.INCOMPLETE_TERMINAL_PAYMENT),
          paymentId: payment.id,
          accountId: payment.accountId,
          journalId: payment.journalId,
          providerReference: payment.providerReference,
          details: `Payment ${payment.referenceId} is CANCELLED without cancelled_at`,
          evidence: { referenceId: payment.referenceId, status: payment.status },
        });
      }

      if (payment.status === 'SUCCEEDED' && collector.totalFindings === findingsBefore) {
        matchedRecords += 1;
      }
    }

    const lastPayment = payments[payments.length - 1];
    paymentCursor = lastPayment?.id;
    if (payments.length < batchSize || paymentCursor === undefined) {
      break;
    }
  }

  return { examined: totalPaymentsExamined, matched: matchedRecords };
}
