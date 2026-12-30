import {
  type Prisma,
  type ReconciliationIssueType,
  type ReconciliationSeverity,
  type PrismaClient,
  type ReconciliationRun,
} from '@prisma/client';
import { AppError, ConflictError, NotFoundError } from '../../lib/errors.js';
import { toRunSummary, mapPersistedDiscrepancy, buildReportFromPersisted } from './report.js';
import {
  type ReconciliationDiscrepancy,
  type ReconciliationReport,
  type ReconciliationRunSummary,
  type PersistReconciliationResult,
} from './types.js';

/**
 * A run that did not complete has no findings to report. Presenting its empty result
 * as a report would look like a clean reconciliation, so it is rejected instead.
 */
export function assertRunCompleted(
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

export async function replayPersistedRun(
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
