import { type PrismaClient } from '@prisma/client';
import { Router } from 'express';
import { z } from 'zod';
import { type BackendConfig } from '../config/env.js';
import { asyncHandler } from '../lib/async-handler.js';
import { createRequireAuth } from '../middleware/auth.js';
import { requireRoles } from '../middleware/rbac.js';

const querySchema = z.object({
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

/** Read-only, bounded inspection of terminal notification delivery failures. */
export function createNotificationOpsRouter(prisma: PrismaClient, config: BackendConfig): Router {
  const router = Router();
  const requireAuth = createRequireAuth(prisma, config);

  router.get(
    '/notifications/dead-letters',
    requireAuth,
    requireRoles('ADMIN', 'SUPPORT', 'RISK_ANALYST'),
    asyncHandler(async (req, res) => {
      const { page, limit } = querySchema.parse(req.query);
      const where = { deadLetteredAt: { not: null } };
      const [rows, total] = await Promise.all([
        prisma.notificationOutbox.findMany({
          where,
          orderBy: [{ deadLetteredAt: 'desc' }, { id: 'asc' }],
          skip: (page - 1) * limit,
          take: limit,
          // Do not expose payloads, deduplication keys, recipient PII, or raw
          // provider errors that may echo request details or credentials.
          select: {
            id: true,
            eventType: true,
            channel: true,
            recipientAccountId: true,
            resourceType: true,
            resourceId: true,
            attemptCount: true,
            maxAttempts: true,
            deadLetteredAt: true,
            createdAt: true,
            updatedAt: true,
            correlationId: true,
          },
        }),
        prisma.notificationOutbox.count({ where }),
      ]);

      res.status(200).json({
        data: { items: rows },
        pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
      });
    }),
  );

  return router;
}
