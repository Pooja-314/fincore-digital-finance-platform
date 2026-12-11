import { Router } from 'express';
import { type Prisma, type PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { type BackendConfig } from '../config/env.js';
import { asyncHandler } from '../lib/async-handler.js';
import { NotFoundError } from '../lib/errors.js';
import { createRequireAuth } from '../middleware/auth.js';
import {
  assertCustomerOwnershipOrPrivileged,
  PRIVILEGED_READ_ROLES,
  requireLinkedCustomerId,
  requireRoles,
} from '../middleware/rbac.js';

const transactionsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  status: z.enum(['DRAFT', 'POSTED', 'VOIDED', 'REVERSED']).optional(),
  journalType: z
    .enum(['TRANSFER', 'DEPOSIT', 'WITHDRAWAL', 'FEE', 'SETTLEMENT', 'REVERSAL', 'ADJUSTMENT'])
    .optional(),
  accountId: z.string().uuid().optional(),
});

export function createTransactionsRouter(prisma: PrismaClient, config: BackendConfig): Router {
  const router = Router();
  const requireAuth = createRequireAuth(prisma, config);

  router.get(
    '/',
    requireAuth,
    requireRoles('CUSTOMER', 'SUPPORT', 'RISK_ANALYST', 'ADMIN'),
    asyncHandler(async (req, res) => {
      const auth = req.auth;
      if (!auth) {
        return;
      }
      const query = transactionsQuerySchema.parse(req.query);
      const isPrivileged = PRIVILEGED_READ_ROLES.includes(auth.role);
      const ownCustomerId = isPrivileged ? undefined : requireLinkedCustomerId(auth);

      if (query.accountId) {
        const targetAccount = await prisma.financialAccount.findUnique({
          where: { id: query.accountId },
          select: { id: true, customerId: true },
        });
        if (!targetAccount) {
          throw new NotFoundError('Financial account not found');
        }
        assertCustomerOwnershipOrPrivileged(auth, targetAccount.customerId);
      }

      const entryFilter: Prisma.LedgerEntryWhereInput = {
        ...(query.accountId !== undefined ? { accountId: query.accountId } : {}),
        ...(ownCustomerId !== undefined ? { account: { customerId: ownCustomerId } } : {}),
      };

      const where: Prisma.LedgerJournalWhereInput = {
        ...(query.status !== undefined ? { status: query.status } : {}),
        ...(query.journalType !== undefined ? { journalType: query.journalType } : {}),
        ...(Object.keys(entryFilter).length > 0 ? { entries: { some: entryFilter } } : {}),
      };

      const skip = (query.page - 1) * query.limit;
      const [rawItems, total] = await Promise.all([
        prisma.ledgerJournal.findMany({
          where,
          skip,
          take: query.limit,
          orderBy: [{ postedAt: 'desc' }, { createdAt: 'desc' }],
          select: {
            id: true,
            referenceId: true,
            journalType: true,
            status: true,
            description: true,
            reversalOfJournalId: true,
            postedAt: true,
            correlationId: true,
            createdAt: true,
            entries: {
              where: ownCustomerId !== undefined ? { account: { customerId: ownCustomerId } } : {},
              orderBy: { lineNumber: 'asc' },
              select: {
                id: true,
                accountId: true,
                direction: true,
                amountMinor: true,
                currencyCode: true,
                lineNumber: true,
              },
            },
          },
        }),
        prisma.ledgerJournal.count({ where }),
      ]);

      const items = rawItems.map((journal) => ({
        ...journal,
        entries: journal.entries.map((entry) => ({
          ...entry,
          amountMinor: entry.amountMinor.toString(),
        })),
      }));

      res.status(200).json({
        data: { items },
        pagination: {
          page: query.page,
          limit: query.limit,
          total,
          totalPages: Math.ceil(total / query.limit),
        },
      });
    }),
  );

  return router;
}
