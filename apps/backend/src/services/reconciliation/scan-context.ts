import { type Prisma, type PrismaClient } from '@prisma/client';
import { DiscrepancyCollector } from './discrepancies.js';
import {
  RECONCILIATION_DEFAULT_BATCH_SIZE,
  RECONCILIATION_DEFAULT_MAX_DISCREPANCIES,
  DEFAULT_STATEMENT_TIMEOUT_MS,
  type ReconciliationEngineOptions,
} from './types.js';

/** One read-only REPEATABLE READ snapshot shared by every scan. */
export interface ScanContext {
  tx: Prisma.TransactionClient;
  asOf: Date;
  batchSize: number;
  collector: DiscrepancyCollector;
}

export async function runInReadSnapshot<T>(
  prisma: PrismaClient,
  options: ReconciliationEngineOptions,
  scan: (context: ScanContext) => Promise<T>,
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
