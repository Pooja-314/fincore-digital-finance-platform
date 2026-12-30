import {
  type Prisma,
  type ReconciliationIssueType,
  ReconciliationSeverity,
  type ReconciliationRun,
} from '@prisma/client';
import {
  RECONCILIATION_REPORT_VERSION,
  type ReconciliationDiscrepancy,
  type ReconciliationReport,
  type ReconciliationRunSummary,
  type SnapshotResult,
} from './types.js';

export function groupByLegacyCategory(items: ReconciliationDiscrepancy[]): {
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

export function buildReport(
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

export function toRunSummary(run: ReconciliationRun): ReconciliationRunSummary {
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

export function mapPersistedDiscrepancy(row: {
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

export function buildReportFromPersisted(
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
