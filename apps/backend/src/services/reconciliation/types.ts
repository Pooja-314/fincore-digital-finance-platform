import {
  type Prisma,
  type ReconciliationIssueType,
  type ReconciliationSeverity,
  type ReconciliationTrigger,
  type ReconciliationRunStatus,
} from '@prisma/client';

export const RECONCILIATION_REPORT_VERSION = 'stage-c-v1';
export const RECONCILIATION_DEFAULT_BATCH_SIZE = 500;
export const RECONCILIATION_DEFAULT_MAX_DISCREPANCIES = 10_000;
export const RECONCILIATION_MAX_PAGE_SIZE = 100;

export const DEFAULT_STATEMENT_TIMEOUT_MS = 30_000;
export const DEFAULT_STALE_WEBHOOK_SECONDS = 900;
export const DEFAULT_STALE_RUN_MS = 30 * 60 * 1000;
export const PERSISTENCE_BATCH_SIZE = 500;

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

export interface SnapshotResult {
  asOf: Date;
  totalPaymentsExamined: number;
  totalWebhookEventsExamined: number;
  totalLedgerJournalsExamined: number;
  matchedRecords: number;
  discrepancies: ReconciliationDiscrepancy[];
  droppedDiscrepancyCount: number;
}

export interface PaymentLinkView {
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
