import {
  Prisma,
  ReconciliationIssueType,
  ReconciliationSeverity,
  type ReconciliationTrigger,
  type PrismaClient,
  type ReconciliationRun,
  type ReconciliationRunStatus,
} from '@prisma/client';
import { sha256Hex } from '../lib/crypto.js';
import { AppError, ConflictError, NotFoundError } from '../lib/errors.js';
import { logEvent } from '../lib/logger.js';

export const RECONCILIATION_REPORT_VERSION = 'stage-c-v1';
export const RECONCILIATION_DEFAULT_BATCH_SIZE = 500;
export const RECONCILIATION_DEFAULT_MAX_DISCREPANCIES = 10_000;
export const RECONCILIATION_MAX_PAGE_SIZE = 100;

const DEFAULT_STATEMENT_TIMEOUT_MS = 30_000;
const DEFAULT_STALE_WEBHOOK_SECONDS = 900;
const DEFAULT_STALE_RUN_MS = 30 * 60 * 1000;
const PERSISTENCE_BATCH_SIZE = 500;

/**
 * Bounded FIFO cache used to deduplicate findings observed after the retained
 * discrepancy cap has been reached. Memory stays constant regardless of how many
 * source records are scanned.
 */
export const RECONCILIATION_DROPPED_DEDUP_CACHE_SIZE = 4096;

export interface ReconciliationDiscrepancy {
  type: ReconciliationIssueType;
  severity: ReconciliationSeverity;
  paymentId: string | null;
  webhookEventId: string | null;
  accountId: string | null;
  journalId: string | null;
  providerReference: string | null;
  details: string;
  evidence: Prisma.InputJsonValue;
  fingerprint: string;
}

export interface ReconciliationReport {
  generatedAt: string;
  asOf: string;
  reportVersion: string;
  runId?: string;
  totalPaymentsExamined: number;
  totalWebhookEventsExamined: number;
  totalLedgerJournalsExamined: number;
  matchedRecords: number;
  mismatches: ReconciliationDiscrepancy[];
  missingRecords: ReconciliationDiscrepancy[];
  duplicateEvents: ReconciliationDiscrepancy[];
  processingErrors: ReconciliationDiscrepancy[];
  discrepancies: ReconciliationDiscrepancy[];
  discrepancyCount: number;
  criticalCount: number;
  warningCount: number;
  infoCount: number;
  truncated: boolean;
  /**
   * Number of post-cap findings accepted by the bounded FIFO deduplication cache.
   * See `DiscrepancyCollector` for the exact semantics: it is deterministic and
   * bounded-memory, but an old dropped duplicate that has left the cache may be
   * counted again.
   */
  droppedDiscrepancyCount: number;
}

export interface ReconciliationRunSummary {
  id: string;
  status: ReconciliationRunStatus;
  trigger: ReconciliationTrigger;
  requestedByUserId: string | null;
  correlationId: string;
  reportVersion: string;
  asOf: string;
  startedAt: string;
  completedAt: string | null;
  totalPaymentsExamined: number;
  totalWebhookEventsExamined: number;
  totalLedgerJournalsExamined: number;
  matchedRecords: number;
  discrepancyCount: number;
  criticalCount: number;
  warningCount: number;
  infoCount: number;
  truncated: boolean;
  droppedDiscrepancyCount: number;
  failureReason: string | null;
  createdAt: string;
}

export interface ReconciliationEngineOptions {
  batchSize?: number;
  maxDiscrepancies?: number;
  statementTimeoutMs?: number;
  staleWebhookSeconds?: number;
  /**
   * Deterministic test seam. Runs after the repeatable-read snapshot timestamp has
   * been read and before any entity scan. It must not use the same Prisma client
   * because the surrounding transaction is read-only.
   */
  snapshotHook?: (() => Promise<void>) | undefined;
}

export interface PersistReconciliationInput {
  trigger: ReconciliationTrigger;
  requestedByUserId: string | null;
  correlationId: string;
  idempotencyKey?: string | undefined;
  options?: ReconciliationEngineOptions | undefined;
  staleRunMs?: number | undefined;
}

export interface PersistReconciliationResult {
  replayed: boolean;
  run: ReconciliationRunSummary;
  report: ReconciliationReport;
}

interface SnapshotResult {
  asOf: Date;
  totalPaymentsExamined: number;
  totalWebhookEventsExamined: number;
  totalLedgerJournalsExamined: number;
  matchedRecords: number;
  discrepancies: ReconciliationDiscrepancy[];
  droppedDiscrepancyCount: number;
}

interface PaymentLinkView {
  id: string;
  providerName: string;
  providerReference: string | null;
  amountMinor: bigint;
  currencyCode: string;
  status: string;
}

export interface JournalIntegrityEntry {
  accountId: string;
  direction: 'DEBIT' | 'CREDIT';
  amountMinor: bigint;
  currencyCode: string;
}

export interface JournalIntegrityResult {
  entryCount: number;
  unbalancedCurrencies: {
    currencyCode: string;
    debitTotalMinor: string;
    creditTotalMinor: string;
  }[];
}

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

/**
 * Collects discrepancies with bounded memory.
 *
 * Retained findings are deduplicated exactly by a Set that can never exceed
 * `maxDiscrepancies`, because a fingerprint is only added to it when the finding
 * is stored. Findings observed after the cap are deduplicated by a fixed-size FIFO
 * cache, so memory does not grow with the number of scanned source records.
 *
 * `droppedDiscrepancyCount` is therefore precisely defined as the number of
 * post-cap findings accepted by the bounded FIFO cache. A duplicate of an older
 * dropped finding that has fallen out of the cache can be counted again; the
 * counter is a deterministic bounded-memory count of omitted findings, not an
 * exact count of every unique omitted fingerprint.
 */
export class DiscrepancyCollector {
  private readonly items: ReconciliationDiscrepancy[] = [];
  private readonly retainedFingerprints = new Set<string>();
  private readonly droppedFingerprints = new Set<string>();
  private readonly droppedFingerprintRing = new Array<string | undefined>(
    RECONCILIATION_DROPPED_DEDUP_CACHE_SIZE,
  ).fill(undefined);
  private droppedRingIndex = 0;
  private droppedRingFilled = 0;
  private acceptedFindings = 0;
  private dropped = 0;

  public constructor(private readonly maxDiscrepancies: number) {}

  public add(input: {
    type: ReconciliationIssueType;
    severity: ReconciliationSeverity;
    paymentId?: string | null;
    webhookEventId?: string | null;
    accountId?: string | null;
    journalId?: string | null;
    providerReference?: string | null;
    details: string;
    evidence?: Prisma.InputJsonValue;
  }): void {
    const details = input.details.slice(0, 1000);
    const paymentId = input.paymentId ?? null;
    const webhookEventId = input.webhookEventId ?? null;
    const accountId = input.accountId ?? null;
    const journalId = input.journalId ?? null;
    const providerReference = input.providerReference ?? null;
    const fingerprint = sha256Hex(
      [
        input.type,
        input.severity,
        paymentId ?? '',
        webhookEventId ?? '',
        accountId ?? '',
        journalId ?? '',
        providerReference ?? '',
        details,
      ].join('|'),
    );

    if (this.retainedFingerprints.has(fingerprint)) {
      return;
    }

    if (this.items.length >= this.maxDiscrepancies) {
      if (this.droppedFingerprints.has(fingerprint)) {
        return;
      }
      this.rememberDroppedFingerprint(fingerprint);
      this.acceptedFindings += 1;
      this.dropped += 1;
      return;
    }

    this.retainedFingerprints.add(fingerprint);
    this.acceptedFindings += 1;
    this.items.push({
      type: input.type,
      severity: input.severity,
      paymentId,
      webhookEventId,
      accountId,
      journalId,
      providerReference,
      details,
      evidence: input.evidence ?? {},
      fingerprint,
    });
  }

  private rememberDroppedFingerprint(fingerprint: string): void {
    if (this.droppedRingFilled === RECONCILIATION_DROPPED_DEDUP_CACHE_SIZE) {
      const evicted = this.droppedFingerprintRing[this.droppedRingIndex];
      if (evicted !== undefined) {
        this.droppedFingerprints.delete(evicted);
      }
    } else {
      this.droppedRingFilled += 1;
    }

    this.droppedFingerprintRing[this.droppedRingIndex] = fingerprint;
    this.droppedRingIndex = (this.droppedRingIndex + 1) % RECONCILIATION_DROPPED_DEDUP_CACHE_SIZE;
    this.droppedFingerprints.add(fingerprint);
  }

  public get totalFindings(): number {
    return this.acceptedFindings;
  }

  public get droppedCount(): number {
    return this.dropped;
  }

  public get findings(): ReconciliationDiscrepancy[] {
    return this.items;
  }
}

function severityFor(type: ReconciliationIssueType): ReconciliationSeverity {
  switch (type) {
    case 'MISSING_LEDGER_POSTING':
    case 'AMOUNT_MISMATCH':
    case 'CURRENCY_MISMATCH':
    case 'ORPHAN_PROVIDER_EVENT':
    case 'WEBHOOK_PAYMENT_LINK_MISMATCH':
    case 'LEDGER_BALANCE_MISMATCH':
    case 'INCOMPLETE_TERMINAL_PAYMENT':
      return ReconciliationSeverity.CRITICAL;
    case 'DUPLICATE_PROVIDER_REFERENCE':
    case 'FAILED_OR_INCOMPLETE_PROCESSING':
    case 'STALE_WEBHOOK':
    case 'MISSING_PROVIDER_EVENT':
    case 'JOURNAL_SHAPE_MISMATCH':
      return ReconciliationSeverity.WARNING;
    default:
      return ReconciliationSeverity.WARNING;
  }
}

function groupByLegacyCategory(items: ReconciliationDiscrepancy[]): {
  mismatches: ReconciliationDiscrepancy[];
  missingRecords: ReconciliationDiscrepancy[];
  duplicateEvents: ReconciliationDiscrepancy[];
  processingErrors: ReconciliationDiscrepancy[];
} {
  const mismatches: ReconciliationDiscrepancy[] = [];
  const missingRecords: ReconciliationDiscrepancy[] = [];
  const duplicateEvents: ReconciliationDiscrepancy[] = [];
  const processingErrors: ReconciliationDiscrepancy[] = [];

  for (const item of items) {
    switch (item.type) {
      case 'ORPHAN_PROVIDER_EVENT':
      case 'MISSING_LEDGER_POSTING':
      case 'MISSING_PROVIDER_EVENT':
        missingRecords.push(item);
        break;
      case 'DUPLICATE_PROVIDER_REFERENCE':
        duplicateEvents.push(item);
        break;
      case 'FAILED_OR_INCOMPLETE_PROCESSING':
      case 'STALE_WEBHOOK':
      case 'WEBHOOK_PAYMENT_LINK_MISMATCH':
      case 'INCOMPLETE_TERMINAL_PAYMENT':
        processingErrors.push(item);
        break;
      case 'AMOUNT_MISMATCH':
      case 'CURRENCY_MISMATCH':
      case 'JOURNAL_SHAPE_MISMATCH':
      case 'LEDGER_BALANCE_MISMATCH':
        mismatches.push(item);
        break;
      default:
        mismatches.push(item);
        break;
    }
  }

  return { mismatches, missingRecords, duplicateEvents, processingErrors };
}

function buildReport(
  result: SnapshotResult,
  meta: { runId?: string; generatedAt?: Date; reportVersion?: string } = {},
): ReconciliationReport {
  const grouped = groupByLegacyCategory(result.discrepancies);
  const criticalCount = result.discrepancies.filter(
    (item) => item.severity === ReconciliationSeverity.CRITICAL,
  ).length;
  const warningCount = result.discrepancies.filter(
    (item) => item.severity === ReconciliationSeverity.WARNING,
  ).length;
  const infoCount = result.discrepancies.filter(
    (item) => item.severity === ReconciliationSeverity.INFO,
  ).length;

  return {
    generatedAt: (meta.generatedAt ?? new Date()).toISOString(),
    asOf: result.asOf.toISOString(),
    reportVersion: meta.reportVersion ?? RECONCILIATION_REPORT_VERSION,
    ...(meta.runId !== undefined ? { runId: meta.runId } : {}),
    totalPaymentsExamined: result.totalPaymentsExamined,
    totalWebhookEventsExamined: result.totalWebhookEventsExamined,
    totalLedgerJournalsExamined: result.totalLedgerJournalsExamined,
    matchedRecords: result.matchedRecords,
    mismatches: grouped.mismatches,
    missingRecords: grouped.missingRecords,
    duplicateEvents: grouped.duplicateEvents,
    processingErrors: grouped.processingErrors,
    discrepancies: result.discrepancies,
    discrepancyCount: result.discrepancies.length,
    criticalCount,
    warningCount,
    infoCount,
    truncated: result.droppedDiscrepancyCount > 0,
    droppedDiscrepancyCount: result.droppedDiscrepancyCount,
  };
}

async function runInReadSnapshot<T>(
  prisma: PrismaClient,
  options: ReconciliationEngineOptions,
  scan: (context: {
    tx: Prisma.TransactionClient;
    asOf: Date;
    batchSize: number;
    collector: DiscrepancyCollector;
  }) => Promise<T>,
): Promise<T> {
  const batchSize = options.batchSize ?? RECONCILIATION_DEFAULT_BATCH_SIZE;
  const maxDiscrepancies = options.maxDiscrepancies ?? RECONCILIATION_DEFAULT_MAX_DISCREPANCIES;
  const statementTimeoutMs = options.statementTimeoutMs ?? DEFAULT_STATEMENT_TIMEOUT_MS;

  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
      await tx.$executeRawUnsafe(
        `SET LOCAL statement_timeout = ${String(Math.trunc(statementTimeoutMs))}`,
      );

      const nowRows = await tx.$queryRaw<{ now: Date }[]>`SELECT now() AS "now"`;
      const asOf = nowRows[0]?.now ?? new Date();

      if (options.snapshotHook) {
        await options.snapshotHook();
      }

      return scan({
        tx,
        asOf,
        batchSize,
        collector: new DiscrepancyCollector(maxDiscrepancies),
      });
    },
    { timeout: Math.max(60_000, statementTimeoutMs + 30_000) },
  );
}

/**
 * Read-only reconciliation engine. Never writes ledger, payment or webhook state.
 *
 * The scan is bounded: every entity is read with ascending keyset batches of
 * `batchSize` rows (default 500) and stored findings are capped by
 * `maxDiscrepancies`. Payments, webhook events and ledger journals are read from
 * one PostgreSQL REPEATABLE READ snapshot so the report compares a consistent
 * point in time.
 */
export async function runPaymentReconciliation(
  prisma: PrismaClient,
  options: ReconciliationEngineOptions = {},
): Promise<ReconciliationReport> {
  const snapshot = await collectReconciliationSnapshot(prisma, options);
  return buildReport(snapshot);
}

export async function collectReconciliationSnapshot(
  prisma: PrismaClient,
  options: ReconciliationEngineOptions = {},
): Promise<SnapshotResult> {
  return runInReadSnapshot(prisma, options, async ({ tx, asOf, batchSize, collector }) => {
    const staleWebhookSeconds = options.staleWebhookSeconds ?? DEFAULT_STALE_WEBHOOK_SECONDS;
    const staleWebhookCutoff = new Date(asOf.getTime() - staleWebhookSeconds * 1000);

    let totalPaymentsExamined = 0;
    let totalWebhookEventsExamined = 0;
    let totalLedgerJournalsExamined = 0;
    let matchedRecords = 0;

    // -------------------------------------------------------------------------
    // 1. Payments: terminal state, posted journal linkage and settlement shape
    // -------------------------------------------------------------------------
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
              (entry) =>
                entry.accountId === payment.clearingAccountId && entry.direction === 'DEBIT',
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

    // -------------------------------------------------------------------------
    // 2. Ledger journals: posted balance and minimum-entry integrity
    // -------------------------------------------------------------------------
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

    // -------------------------------------------------------------------------
    // 3. Webhook events: processing state, linkage and payment matching
    // -------------------------------------------------------------------------
    let webhookCursor: string | undefined;
    for (;;) {
      const webhookEvents = await tx.webhookEvent.findMany({
        ...(webhookCursor !== undefined ? { where: { id: { gt: webhookCursor } } } : {}),
        orderBy: { id: 'asc' },
        take: batchSize,
      });
      if (webhookEvents.length === 0) {
        break;
      }

      const references = [
        ...new Set(
          webhookEvents
            .map((event) => event.providerReference)
            .filter((reference): reference is string => reference !== null),
        ),
      ];
      const paymentIds = [
        ...new Set(
          webhookEvents
            .map((event) => event.paymentId)
            .filter((paymentId): paymentId is string => paymentId !== null),
        ),
      ];

      const linkFilters: Prisma.PaymentWhereInput[] = [];
      if (references.length > 0) {
        linkFilters.push({ providerReference: { in: references } });
      }
      if (paymentIds.length > 0) {
        linkFilters.push({ id: { in: paymentIds } });
      }

      const linkedPayments =
        linkFilters.length > 0
          ? await tx.payment.findMany({
              where: { OR: linkFilters },
              select: {
                id: true,
                providerName: true,
                providerReference: true,
                amountMinor: true,
                currencyCode: true,
                status: true,
              },
            })
          : [];

      const byProviderReference = new Map<string, PaymentLinkView>();
      const byId = new Map<string, PaymentLinkView>();
      for (const linked of linkedPayments) {
        byId.set(linked.id, linked);
        if (linked.providerReference !== null) {
          byProviderReference.set(`${linked.providerName}:${linked.providerReference}`, linked);
        }
      }

      for (const event of webhookEvents) {
        totalWebhookEventsExamined += 1;
        const key =
          event.providerReference !== null
            ? `${event.providerName}:${event.providerReference}`
            : null;
        const linked = key !== null ? byProviderReference.get(key) : undefined;
        const linkedById = event.paymentId !== null ? byId.get(event.paymentId) : undefined;

        if (event.processingStatus === 'FAILED') {
          collector.add({
            type: ReconciliationIssueType.FAILED_OR_INCOMPLETE_PROCESSING,
            severity: severityFor(ReconciliationIssueType.FAILED_OR_INCOMPLETE_PROCESSING),
            paymentId: event.paymentId,
            webhookEventId: event.id,
            providerReference: event.providerReference,
            details: `Webhook event ${event.externalEventId} failed processing: ${(event.lastError ?? 'unknown error').slice(0, 200)}`,
            evidence: {
              externalEventId: event.externalEventId,
              eventType: event.eventType,
              processingStatus: event.processingStatus,
              attemptCount: event.attemptCount,
            },
          });
        }

        if (
          event.processingStatus === 'RECEIVED' &&
          event.createdAt.getTime() < staleWebhookCutoff.getTime()
        ) {
          collector.add({
            type: ReconciliationIssueType.STALE_WEBHOOK,
            severity: severityFor(ReconciliationIssueType.STALE_WEBHOOK),
            paymentId: event.paymentId,
            webhookEventId: event.id,
            providerReference: event.providerReference,
            details: `Webhook event ${event.externalEventId} has remained RECEIVED since ${event.createdAt.toISOString()}`,
            evidence: {
              externalEventId: event.externalEventId,
              eventType: event.eventType,
              createdAt: event.createdAt.toISOString(),
              staleAfterSeconds: staleWebhookSeconds,
            },
          });
        }

        if (event.paymentId !== null && linkedById === undefined) {
          collector.add({
            type: ReconciliationIssueType.WEBHOOK_PAYMENT_LINK_MISMATCH,
            severity: severityFor(ReconciliationIssueType.WEBHOOK_PAYMENT_LINK_MISMATCH),
            paymentId: event.paymentId,
            webhookEventId: event.id,
            providerReference: event.providerReference,
            details: `Webhook event ${event.externalEventId} references missing payment ${event.paymentId}`,
            evidence: {
              externalEventId: event.externalEventId,
              linkedPaymentId: event.paymentId,
            },
          });
        } else if (
          linked !== undefined &&
          event.paymentId !== null &&
          event.paymentId !== linked.id
        ) {
          collector.add({
            type: ReconciliationIssueType.WEBHOOK_PAYMENT_LINK_MISMATCH,
            severity: severityFor(ReconciliationIssueType.WEBHOOK_PAYMENT_LINK_MISMATCH),
            paymentId: linked.id,
            webhookEventId: event.id,
            providerReference: event.providerReference,
            details: `Webhook event ${event.externalEventId} is linked to payment ${event.paymentId} but its provider reference belongs to payment ${linked.id}`,
            evidence: {
              externalEventId: event.externalEventId,
              linkedPaymentId: event.paymentId,
              providerReferencePaymentId: linked.id,
            },
          });
        } else if (
          linkedById !== undefined &&
          event.providerReference !== null &&
          linkedById.providerReference !== event.providerReference
        ) {
          collector.add({
            type: ReconciliationIssueType.WEBHOOK_PAYMENT_LINK_MISMATCH,
            severity: severityFor(ReconciliationIssueType.WEBHOOK_PAYMENT_LINK_MISMATCH),
            paymentId: linkedById.id,
            webhookEventId: event.id,
            providerReference: event.providerReference,
            details: `Webhook event ${event.externalEventId} references payment ${linkedById.id} with a different provider reference`,
            evidence: {
              externalEventId: event.externalEventId,
              webhookProviderReference: event.providerReference,
              paymentProviderReference: linkedById.providerReference,
            },
          });
        }

        if (linked === undefined && event.eventType === 'payment.succeeded') {
          collector.add({
            type: ReconciliationIssueType.ORPHAN_PROVIDER_EVENT,
            severity: severityFor(ReconciliationIssueType.ORPHAN_PROVIDER_EVENT),
            paymentId: event.paymentId,
            webhookEventId: event.id,
            providerReference: event.providerReference,
            details: `Succeeded webhook event ${event.externalEventId} has no matching internal payment`,
            evidence: {
              externalEventId: event.externalEventId,
              providerName: event.providerName,
              providerReference: event.providerReference,
            },
          });
        }

        if (linked !== undefined) {
          if (event.amountMinor !== null && event.amountMinor !== linked.amountMinor) {
            collector.add({
              type: ReconciliationIssueType.AMOUNT_MISMATCH,
              severity: severityFor(ReconciliationIssueType.AMOUNT_MISMATCH),
              paymentId: linked.id,
              webhookEventId: event.id,
              providerReference: event.providerReference,
              details: `Webhook amount (${event.amountMinor.toString()}) differs from payment amount (${linked.amountMinor.toString()})`,
              evidence: {
                externalEventId: event.externalEventId,
                webhookAmountMinor: event.amountMinor.toString(),
                paymentAmountMinor: linked.amountMinor.toString(),
              },
            });
          }
          if (event.currencyCode !== null && event.currencyCode !== linked.currencyCode) {
            collector.add({
              type: ReconciliationIssueType.CURRENCY_MISMATCH,
              severity: severityFor(ReconciliationIssueType.CURRENCY_MISMATCH),
              paymentId: linked.id,
              webhookEventId: event.id,
              providerReference: event.providerReference,
              details: `Webhook currency (${event.currencyCode}) differs from payment currency (${linked.currencyCode})`,
              evidence: {
                externalEventId: event.externalEventId,
                webhookCurrency: event.currencyCode,
                paymentCurrency: linked.currencyCode,
              },
            });
          }
          if (
            event.eventType === 'payment.succeeded' &&
            (linked.status === 'FAILED' || linked.status === 'CANCELLED')
          ) {
            collector.add({
              type: ReconciliationIssueType.FAILED_OR_INCOMPLETE_PROCESSING,
              severity: severityFor(ReconciliationIssueType.FAILED_OR_INCOMPLETE_PROCESSING),
              paymentId: linked.id,
              webhookEventId: event.id,
              providerReference: event.providerReference,
              details: `Succeeded webhook ${event.externalEventId} is linked to payment in terminal ${linked.status} state`,
              evidence: {
                externalEventId: event.externalEventId,
                paymentStatus: linked.status,
              },
            });
          }
        }
      }

      const lastWebhook = webhookEvents[webhookEvents.length - 1];
      webhookCursor = lastWebhook?.id;
      if (webhookEvents.length < batchSize || webhookCursor === undefined) {
        break;
      }
    }

    // -------------------------------------------------------------------------
    // 4. Duplicate successful webhook events (SQL aggregate, bounded pages)
    // -------------------------------------------------------------------------
    let duplicateOffset = 0;
    for (;;) {
      const duplicates = await tx.$queryRaw<
        {
          provider_name: string;
          provider_reference: string;
          duplicate_count: number;
          webhook_event_id: string;
          payment_id: string | null;
        }[]
      >`
      SELECT
        "provider_name",
        "provider_reference",
        COUNT(*)::int AS "duplicate_count",
        MIN("id"::text) AS "webhook_event_id",
        MIN("payment_id"::text) AS "payment_id"
      FROM "webhook_events"
      WHERE "event_type" = 'payment.succeeded'
        AND "provider_reference" IS NOT NULL
      GROUP BY "provider_name", "provider_reference"
      HAVING COUNT(*) > 1
      ORDER BY "provider_name", "provider_reference"
      LIMIT ${batchSize} OFFSET ${duplicateOffset}
    `;
      if (duplicates.length === 0) {
        break;
      }

      for (const duplicate of duplicates) {
        collector.add({
          type: ReconciliationIssueType.DUPLICATE_PROVIDER_REFERENCE,
          severity: severityFor(ReconciliationIssueType.DUPLICATE_PROVIDER_REFERENCE),
          paymentId: duplicate.payment_id,
          webhookEventId: duplicate.webhook_event_id,
          providerReference: duplicate.provider_reference,
          details: `Multiple payment.succeeded webhook events (${String(duplicate.duplicate_count)}) observed for ${duplicate.provider_name}:${duplicate.provider_reference}`,
          evidence: {
            providerName: duplicate.provider_name,
            duplicateCount: duplicate.duplicate_count,
          },
        });
      }

      duplicateOffset += duplicates.length;
      if (duplicates.length < batchSize) {
        break;
      }
    }

    // -------------------------------------------------------------------------
    // 5. SUCCEEDED payments without a matching successful webhook event
    // -------------------------------------------------------------------------
    let missingProviderOffset = 0;
    for (;;) {
      const missing = await tx.$queryRaw<
        {
          id: string;
          reference_id: string;
          provider_name: string;
          provider_reference: string | null;
        }[]
      >`
      SELECT
        p."id",
        p."reference_id",
        p."provider_name",
        p."provider_reference"
      FROM "payments" p
      WHERE p."status" = 'SUCCEEDED'
        AND NOT EXISTS (
          SELECT 1
          FROM "webhook_events" w
          WHERE w."provider_name" = p."provider_name"
            AND w."provider_reference" = p."provider_reference"
            AND w."event_type" = 'payment.succeeded'
        )
      ORDER BY p."id"
      LIMIT ${batchSize} OFFSET ${missingProviderOffset}
    `;
      if (missing.length === 0) {
        break;
      }

      for (const payment of missing) {
        collector.add({
          type: ReconciliationIssueType.MISSING_PROVIDER_EVENT,
          severity: severityFor(ReconciliationIssueType.MISSING_PROVIDER_EVENT),
          paymentId: payment.id,
          providerReference: payment.provider_reference,
          details: `SUCCEEDED payment ${payment.reference_id} has no payment.succeeded webhook event`,
          evidence: {
            referenceId: payment.reference_id,
            providerName: payment.provider_name,
          },
        });
      }

      missingProviderOffset += missing.length;
      if (missing.length < batchSize) {
        break;
      }
    }

    return {
      asOf,
      totalPaymentsExamined,
      totalWebhookEventsExamined,
      totalLedgerJournalsExamined,
      matchedRecords,
      discrepancies: collector.findings,
      droppedDiscrepancyCount: collector.droppedCount,
    };
  });
}

function toRunSummary(run: ReconciliationRun): ReconciliationRunSummary {
  return {
    id: run.id,
    status: run.status,
    trigger: run.trigger,
    requestedByUserId: run.requestedByUserId,
    correlationId: run.correlationId,
    reportVersion: run.reportVersion,
    asOf: run.asOf.toISOString(),
    startedAt: run.startedAt.toISOString(),
    completedAt: run.completedAt?.toISOString() ?? null,
    totalPaymentsExamined: run.totalPaymentsExamined,
    totalWebhookEventsExamined: run.totalWebhookEventsExamined,
    totalLedgerJournalsExamined: run.totalLedgerJournalsExamined,
    matchedRecords: run.matchedRecords,
    discrepancyCount: run.discrepancyCount,
    criticalCount: run.criticalCount,
    warningCount: run.warningCount,
    infoCount: run.infoCount,
    truncated: run.truncated,
    droppedDiscrepancyCount: run.droppedDiscrepancyCount,
    failureReason: run.failureReason,
    createdAt: run.createdAt.toISOString(),
  };
}

function mapPersistedDiscrepancy(row: {
  type: ReconciliationIssueType;
  severity: ReconciliationSeverity;
  paymentId: string | null;
  webhookEventId: string | null;
  accountId: string | null;
  journalId: string | null;
  providerReference: string | null;
  details: string;
  evidence: Prisma.JsonValue;
  fingerprint: string;
}): ReconciliationDiscrepancy {
  return {
    type: row.type,
    severity: row.severity,
    paymentId: row.paymentId,
    webhookEventId: row.webhookEventId,
    accountId: row.accountId,
    journalId: row.journalId,
    providerReference: row.providerReference,
    details: row.details,
    evidence: row.evidence as Prisma.InputJsonValue,
    fingerprint: row.fingerprint,
  };
}

function buildReportFromPersisted(
  run: ReconciliationRun,
  discrepancies: ReconciliationDiscrepancy[],
): ReconciliationReport {
  return buildReport(
    {
      asOf: run.asOf,
      totalPaymentsExamined: run.totalPaymentsExamined,
      totalWebhookEventsExamined: run.totalWebhookEventsExamined,
      totalLedgerJournalsExamined: run.totalLedgerJournalsExamined,
      matchedRecords: run.matchedRecords,
      discrepancies,
      droppedDiscrepancyCount: run.droppedDiscrepancyCount,
    },
    {
      runId: run.id,
      generatedAt: run.completedAt ?? run.startedAt,
      reportVersion: run.reportVersion,
    },
  );
}

function sanitizeFailureReason(error: unknown): string {
  if (error instanceof Error) {
    if (/statement timeout|canceling statement/i.test(error.message)) {
      return 'Reconciliation computation exceeded the statement timeout';
    }
    return `Reconciliation computation failed (${error.name.slice(0, 80)})`;
  }
  return 'Reconciliation computation failed with an unknown error';
}

async function recordFailedRun(
  prisma: PrismaClient,
  runId: string,
  error: unknown,
  correlationId: string,
  requestedByUserId: string | null,
): Promise<void> {
  const reason = sanitizeFailureReason(error);
  logEvent('error', 'reconciliation_run_failed', {
    runId,
    correlationId,
    reason,
    errorName: error instanceof Error ? error.name : 'UnknownError',
  });

  try {
    await prisma.$transaction(async (tx) => {
      const updated = await tx.reconciliationRun.updateMany({
        where: { id: runId, status: 'RUNNING' },
        data: {
          status: 'FAILED',
          completedAt: new Date(),
          failureReason: reason,
        },
      });
      if (updated.count === 0) {
        return;
      }
      await tx.auditEvent.create({
        data: {
          actorId: requestedByUserId,
          actorType: requestedByUserId === null ? 'SYSTEM' : 'OPERATOR',
          action: 'RECONCILIATION_RUN_FAILED',
          resourceType: 'RECONCILIATION_RUN',
          resourceId: runId,
          correlationId,
          metadata: {
            runId,
            reportVersion: RECONCILIATION_REPORT_VERSION,
            failureReason: reason,
          },
        },
      });
    });
  } catch (persistError) {
    logEvent('error', 'reconciliation_failure_record_failed', {
      runId,
      correlationId,
      errorName: persistError instanceof Error ? persistError.name : 'UnknownError',
    });
  }
}

/**
 * Recovers RUNNING rows abandoned by a crashed process. Called before a new manual
 * run so operators are not left with an ambiguous in-progress record. The default
 * threshold is 30 minutes, far above the bounded statement timeout.
 */
export async function recoverStaleReconciliationRuns(
  prisma: PrismaClient,
  staleRunMs: number,
  recoveryCorrelationId: string,
): Promise<number> {
  const cutoff = new Date(Date.now() - staleRunMs);

  return prisma.$transaction(async (tx) => {
    const stale = await tx.$queryRaw<
      { id: string; correlation_id: string; requested_by_user_id: string | null }[]
    >`
      SELECT "id", "correlation_id", "requested_by_user_id"
      FROM "reconciliation_runs"
      WHERE "status" = 'RUNNING' AND "started_at" < ${cutoff}
      ORDER BY "started_at"
      FOR UPDATE SKIP LOCKED
    `;

    let recovered = 0;
    for (const row of stale) {
      const updated = await tx.reconciliationRun.updateMany({
        where: { id: row.id, status: 'RUNNING' },
        data: {
          status: 'FAILED',
          completedAt: new Date(),
          failureReason: 'Recovered stale RUNNING reconciliation run',
        },
      });
      if (updated.count === 0) {
        continue;
      }
      recovered += 1;
      await tx.auditEvent.create({
        data: {
          actorId: null,
          actorType: 'SYSTEM',
          action: 'RECONCILIATION_RUN_RECOVERED',
          resourceType: 'RECONCILIATION_RUN',
          resourceId: row.id,
          correlationId: recoveryCorrelationId,
          metadata: {
            runId: row.id,
            originalCorrelationId: row.correlation_id,
            recoveryCorrelationId,
            failureReason: 'Recovered stale RUNNING reconciliation run',
          },
        },
      });
    }

    return recovered;
  });
}

/**
 * Creates a durable run, computes a consistent snapshot, and persists the report,
 * discrepancies and audit event in one final transaction. On failure the run is
 * durably marked FAILED with a sanitized reason and failure audit evidence.
 */
export async function runAndPersistReconciliation(
  prisma: PrismaClient,
  input: PersistReconciliationInput,
): Promise<PersistReconciliationResult> {
  const idempotencyKeyHash =
    input.idempotencyKey !== undefined && input.idempotencyKey.length > 0
      ? sha256Hex(
          ['reconciliation-run', input.requestedByUserId ?? 'system', input.idempotencyKey].join(
            ':',
          ),
        )
      : null;

  // Recover stale RUNNING rows before the idempotency lookup so a retry that
  // reuses the key of an abandoned run observes the recovered FAILED run instead
  // of being permanently rejected as in-progress.
  await recoverStaleReconciliationRuns(
    prisma,
    input.staleRunMs ?? DEFAULT_STALE_RUN_MS,
    input.correlationId,
  );

  if (idempotencyKeyHash !== null) {
    const existing = await prisma.reconciliationRun.findUnique({
      where: { idempotencyKeyHash },
    });
    if (existing !== null) {
      return replayPersistedRun(prisma, existing);
    }
  }

  let run: ReconciliationRun;
  try {
    run = await prisma.reconciliationRun.create({
      data: {
        trigger: input.trigger,
        requestedByUserId: input.requestedByUserId,
        correlationId: input.correlationId,
        reportVersion: RECONCILIATION_REPORT_VERSION,
        asOf: new Date(),
        ...(idempotencyKeyHash !== null ? { idempotencyKeyHash } : {}),
      },
    });
  } catch (error) {
    if (
      idempotencyKeyHash !== null &&
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2002'
    ) {
      const existing = await prisma.reconciliationRun.findUnique({
        where: { idempotencyKeyHash },
      });
      if (existing !== null) {
        return replayPersistedRun(prisma, existing);
      }
    }
    throw error;
  }

  let snapshot: SnapshotResult;
  try {
    snapshot = await collectReconciliationSnapshot(prisma, input.options ?? {});
  } catch (error) {
    await recordFailedRun(prisma, run.id, error, input.correlationId, input.requestedByUserId);
    throw error;
  }

  const criticalCount = snapshot.discrepancies.filter(
    (item) => item.severity === ReconciliationSeverity.CRITICAL,
  ).length;
  const warningCount = snapshot.discrepancies.filter(
    (item) => item.severity === ReconciliationSeverity.WARNING,
  ).length;
  const infoCount = snapshot.discrepancies.filter(
    (item) => item.severity === ReconciliationSeverity.INFO,
  ).length;
  const completedAt = new Date();

  try {
    await prisma.$transaction(
      async (tx) => {
        const locked = await tx.$queryRaw<{ status: string }[]>`
          SELECT "status"
          FROM "reconciliation_runs"
          WHERE "id" = ${run.id}::uuid
          FOR UPDATE
        `;
        if (locked[0]?.status !== 'RUNNING') {
          throw new ConflictError(
            'Reconciliation run is no longer RUNNING',
            'RECONCILIATION_RUN_NOT_RUNNING',
          );
        }

        for (
          let offset = 0;
          offset < snapshot.discrepancies.length;
          offset += PERSISTENCE_BATCH_SIZE
        ) {
          const batch = snapshot.discrepancies.slice(offset, offset + PERSISTENCE_BATCH_SIZE);
          await tx.reconciliationDiscrepancy.createMany({
            data: batch.map((item) => ({
              runId: run.id,
              type: item.type,
              severity: item.severity,
              paymentId: item.paymentId,
              webhookEventId: item.webhookEventId,
              accountId: item.accountId,
              journalId: item.journalId,
              providerReference: item.providerReference,
              details: item.details,
              evidence: item.evidence,
              fingerprint: item.fingerprint,
            })),
          });
        }

        await tx.reconciliationRun.update({
          where: { id: run.id },
          data: {
            status: 'COMPLETED',
            completedAt,
            asOf: snapshot.asOf,
            totalPaymentsExamined: snapshot.totalPaymentsExamined,
            totalWebhookEventsExamined: snapshot.totalWebhookEventsExamined,
            totalLedgerJournalsExamined: snapshot.totalLedgerJournalsExamined,
            matchedRecords: snapshot.matchedRecords,
            discrepancyCount: snapshot.discrepancies.length,
            criticalCount,
            warningCount,
            infoCount,
            truncated: snapshot.droppedDiscrepancyCount > 0,
            droppedDiscrepancyCount: snapshot.droppedDiscrepancyCount,
          },
        });

        await tx.auditEvent.create({
          data: {
            actorId: input.requestedByUserId,
            actorType: input.requestedByUserId === null ? 'SYSTEM' : 'OPERATOR',
            action: 'RECONCILIATION_RUN_COMPLETED',
            resourceType: 'RECONCILIATION_RUN',
            resourceId: run.id,
            correlationId: input.correlationId,
            metadata: {
              runId: run.id,
              trigger: input.trigger,
              reportVersion: RECONCILIATION_REPORT_VERSION,
              asOf: snapshot.asOf.toISOString(),
              totalPaymentsExamined: snapshot.totalPaymentsExamined,
              totalWebhookEventsExamined: snapshot.totalWebhookEventsExamined,
              totalLedgerJournalsExamined: snapshot.totalLedgerJournalsExamined,
              matchedRecords: snapshot.matchedRecords,
              discrepancyCount: snapshot.discrepancies.length,
              criticalCount,
              warningCount,
              infoCount,
              truncated: snapshot.droppedDiscrepancyCount > 0,
              droppedDiscrepancyCount: snapshot.droppedDiscrepancyCount,
            },
          },
        });
      },
      { timeout: 60_000 },
    );
  } catch (error) {
    // Otherwise the run would stay RUNNING until stale recovery. This only affects a run
    // that is still RUNNING, so a commit that actually succeeded is never overwritten.
    await recordFailedRun(prisma, run.id, error, input.correlationId, input.requestedByUserId);
    throw error;
  }

  const completed = await prisma.reconciliationRun.findUniqueOrThrow({
    where: { id: run.id },
  });
  const report = buildReport(snapshot, {
    runId: run.id,
    generatedAt: completed.completedAt ?? completed.startedAt,
    reportVersion: completed.reportVersion,
  });

  return { replayed: false, run: toRunSummary(completed), report };
}

/**
 * A run that did not complete has no findings to report. Presenting its empty result
 * as a report would look like a clean reconciliation, so it is rejected instead.
 */
function assertRunCompleted(
  run: Pick<ReconciliationRun, 'id' | 'status' | 'failureReason'>,
  inProgressMessage: string,
): void {
  if (run.status === 'RUNNING') {
    throw new ConflictError(inProgressMessage, 'RECONCILIATION_RUN_IN_PROGRESS');
  }
  if (run.status === 'FAILED') {
    throw new AppError(
      409,
      'RECONCILIATION_RUN_FAILED',
      'Reconciliation run failed and has no valid report; start a new run with a new Idempotency-Key',
      { runId: run.id, failureReason: run.failureReason },
    );
  }
}

async function replayPersistedRun(
  prisma: PrismaClient,
  run: ReconciliationRun,
): Promise<PersistReconciliationResult> {
  assertRunCompleted(run, 'An identical reconciliation run is still in progress');

  const persisted = await prisma.reconciliationDiscrepancy.findMany({
    where: { runId: run.id },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  const report = buildReportFromPersisted(run, persisted.map(mapPersistedDiscrepancy));

  return { replayed: true, run: toRunSummary(run), report };
}

export async function getReconciliationRun(
  prisma: PrismaClient,
  runId: string,
): Promise<{ run: ReconciliationRunSummary; report: ReconciliationReport | null }> {
  const run = await prisma.reconciliationRun.findUnique({ where: { id: runId } });
  if (run === null) {
    throw new NotFoundError('Reconciliation run not found');
  }
  if (run.status !== 'COMPLETED') {
    // Only a completed run has a report; `run.status` and `run.failureReason` explain why.
    return { run: toRunSummary(run), report: null };
  }

  const persisted = await prisma.reconciliationDiscrepancy.findMany({
    where: { runId },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });

  return {
    run: toRunSummary(run),
    report: buildReportFromPersisted(run, persisted.map(mapPersistedDiscrepancy)),
  };
}

export async function listReconciliationRuns(
  prisma: PrismaClient,
  input: { page: number; limit: number },
): Promise<{ items: ReconciliationRunSummary[]; total: number }> {
  const skip = (input.page - 1) * input.limit;
  const [runs, total] = await Promise.all([
    prisma.reconciliationRun.findMany({
      orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
      skip,
      take: input.limit,
    }),
    prisma.reconciliationRun.count(),
  ]);

  return { items: runs.map(toRunSummary), total };
}

export async function listReconciliationDiscrepancies(
  prisma: PrismaClient,
  runId: string,
  input: {
    page: number;
    limit: number;
    type?: ReconciliationIssueType | undefined;
    severity?: ReconciliationSeverity | undefined;
    paymentId?: string | undefined;
    providerReference?: string | undefined;
  },
): Promise<{ items: ReconciliationDiscrepancy[]; total: number }> {
  const run = await prisma.reconciliationRun.findUnique({
    where: { id: runId },
    select: { id: true, status: true, failureReason: true },
  });
  if (run === null) {
    throw new NotFoundError('Reconciliation run not found');
  }
  assertRunCompleted(run, 'Reconciliation run is still in progress');

  const where: Prisma.ReconciliationDiscrepancyWhereInput = {
    runId,
    ...(input.type !== undefined ? { type: input.type } : {}),
    ...(input.severity !== undefined ? { severity: input.severity } : {}),
    ...(input.paymentId !== undefined ? { paymentId: input.paymentId } : {}),
    ...(input.providerReference !== undefined
      ? { providerReference: input.providerReference }
      : {}),
  };
  const skip = (input.page - 1) * input.limit;
  const [rows, total] = await Promise.all([
    prisma.reconciliationDiscrepancy.findMany({
      where,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      skip,
      take: input.limit,
    }),
    prisma.reconciliationDiscrepancy.count({ where }),
  ]);

  return { items: rows.map(mapPersistedDiscrepancy), total };
}
