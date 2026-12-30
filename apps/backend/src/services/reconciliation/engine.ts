import { type PrismaClient } from '@prisma/client';
import { buildReport } from './report.js';
import { runInReadSnapshot } from './scan-context.js';
import { scanJournals } from './scan-journals.js';
import { scanPayments } from './scan-payments.js';
import { scanDuplicateProviderEvents, scanMissingProviderEvents } from './scan-provider-events.js';
import { scanWebhookEvents } from './scan-webhooks.js';
import {
  DEFAULT_STALE_WEBHOOK_SECONDS,
  type ReconciliationReport,
  type ReconciliationEngineOptions,
  type SnapshotResult,
} from './types.js';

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
  return runInReadSnapshot(prisma, options, async (context) => {
    // The order decides which findings are kept once maxDiscrepancies is reached.
    const payments = await scanPayments(context);
    const journals = await scanJournals(context);
    const webhooks = await scanWebhookEvents(
      context,
      options.staleWebhookSeconds ?? DEFAULT_STALE_WEBHOOK_SECONDS,
    );
    await scanDuplicateProviderEvents(context);
    await scanMissingProviderEvents(context);

    return {
      asOf: context.asOf,
      totalPaymentsExamined: payments.examined,
      totalWebhookEventsExamined: webhooks.examined,
      totalLedgerJournalsExamined: journals.examined,
      matchedRecords: payments.matched + journals.matched + webhooks.matched,
      discrepancies: context.collector.findings,
      droppedDiscrepancyCount: context.collector.droppedCount,
    };
  });
}
