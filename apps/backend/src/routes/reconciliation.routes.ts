import { Router } from 'express';
import {
  ReconciliationIssueType,
  ReconciliationSeverity,
  ReconciliationTrigger,
  type PrismaClient,
} from '@prisma/client';
import { z } from 'zod';
import { type BackendConfig } from '../config/env.js';
import { asyncHandler } from '../lib/async-handler.js';
import { ValidationError } from '../lib/errors.js';
import { createRequireAuth } from '../middleware/auth.js';
import { requireRoles } from '../middleware/rbac.js';
import {
  type ReconciliationEngineOptions,
  getReconciliationRun,
  listReconciliationDiscrepancies,
  listReconciliationRuns,
  runAndPersistReconciliation,
  runPaymentReconciliation,
} from '../services/reconciliation.service.js';

const pageSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

const discrepancyFilterSchema = z.object({
  type: z.nativeEnum(ReconciliationIssueType).optional(),
  severity: z.nativeEnum(ReconciliationSeverity).optional(),
  paymentId: z.string().uuid().optional(),
  providerReference: z.string().min(1).max(160).optional(),
});

const runIdParamsSchema = z.object({
  runId: z.string().uuid(),
});

function engineOptions(config: BackendConfig): ReconciliationEngineOptions {
  return {
    batchSize: config.RECONCILIATION_BATCH_SIZE,
    maxDiscrepancies: config.RECONCILIATION_MAX_DISCREPANCIES,
    statementTimeoutMs: config.RECONCILIATION_STATEMENT_TIMEOUT_MS,
    staleWebhookSeconds: config.RECONCILIATION_STALE_WEBHOOK_SECONDS,
  };
}

function pagination(
  page: number,
  limit: number,
  total: number,
): {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
} {
  return {
    page,
    limit,
    total,
    totalPages: Math.ceil(total / limit),
  };
}

export function createReconciliationRouter(prisma: PrismaClient, config: BackendConfig): Router {
  const router = Router();
  const requireAuth = createRequireAuth(prisma, config);

  router.get(
    '/reconciliation',
    requireAuth,
    requireRoles('ADMIN', 'RISK_ANALYST'),
    asyncHandler(async (_req, res) => {
      // Legacy live-report endpoint: shape and full arrays preserved for clients.
      const report = await runPaymentReconciliation(prisma, engineOptions(config));
      res.status(200).json({ data: { report } });
    }),
  );

  router.post(
    '/reconciliation/run',
    requireAuth,
    requireRoles('ADMIN', 'RISK_ANALYST'),
    asyncHandler(async (req, res) => {
      const auth = req.auth;
      if (!auth) {
        return;
      }

      const rawIdempotencyKey = req.header('idempotency-key');
      if (rawIdempotencyKey !== undefined) {
        if (rawIdempotencyKey.length < 1 || rawIdempotencyKey.length > 160) {
          throw new ValidationError('Idempotency-Key must be between 1 and 160 characters');
        }
      }

      const result = await runAndPersistReconciliation(prisma, {
        trigger: ReconciliationTrigger.MANUAL,
        requestedByUserId: auth.userId,
        correlationId: req.correlationId,
        idempotencyKey: rawIdempotencyKey,
        options: engineOptions(config),
        staleRunMs: config.RECONCILIATION_STALE_RUN_MS,
      });

      res.status(200).json({
        data: {
          runId: result.run.id,
          run: result.run,
          report: result.report,
          replayed: result.replayed,
        },
      });
    }),
  );

  router.get(
    '/reconciliation/runs',
    requireAuth,
    requireRoles('ADMIN', 'RISK_ANALYST'),
    asyncHandler(async (req, res) => {
      const query = pageSchema.parse(req.query);
      const result = await listReconciliationRuns(prisma, query);
      res.status(200).json({
        data: { items: result.items },
        pagination: pagination(query.page, query.limit, result.total),
      });
    }),
  );

  router.get(
    '/reconciliation/runs/:runId',
    requireAuth,
    requireRoles('ADMIN', 'RISK_ANALYST'),
    asyncHandler(async (req, res) => {
      const params = runIdParamsSchema.parse(req.params);
      const result = await getReconciliationRun(prisma, params.runId);
      res.status(200).json({ data: result });
    }),
  );

  router.get(
    '/reconciliation/runs/:runId/discrepancies',
    requireAuth,
    requireRoles('ADMIN', 'RISK_ANALYST'),
    asyncHandler(async (req, res) => {
      const params = runIdParamsSchema.parse(req.params);
      const query = pageSchema.merge(discrepancyFilterSchema).parse(req.query);
      const result = await listReconciliationDiscrepancies(prisma, params.runId, query);
      res.status(200).json({
        data: { items: result.items },
        pagination: pagination(query.page, query.limit, result.total),
      });
    }),
  );

  return router;
}
