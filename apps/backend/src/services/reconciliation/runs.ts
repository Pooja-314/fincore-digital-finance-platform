import {
  Prisma,
  ReconciliationSeverity,
  type PrismaClient,
  type ReconciliationRun,
} from '@prisma/client';
import { sha256Hex } from '../../lib/crypto.js';
import { ConflictError } from '../../lib/errors.js';
import { logEvent } from '../../lib/logger.js';
import { collectReconciliationSnapshot } from './engine.js';
import { replayPersistedRun } from './queries.js';
import { buildReport, toRunSummary } from './report.js';
import {
  RECONCILIATION_REPORT_VERSION,
  DEFAULT_STALE_RUN_MS,
  PERSISTENCE_BATCH_SIZE,
  type PersistReconciliationInput,
  type PersistReconciliationResult,
  type SnapshotResult,
} from './types.js';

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
