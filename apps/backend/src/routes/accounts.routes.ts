import { Router } from 'express';
import { type Prisma, type PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { type BackendConfig } from '../config/env.js';
import { getAccountBalances } from '../db/ledger.js';
import { asyncHandler } from '../lib/async-handler.js';
import { ForbiddenError, NotFoundError } from '../lib/errors.js';
import { createRequireAuth } from '../middleware/auth.js';
import {
  assertCustomerOwnershipOrPrivileged,
  PRIVILEGED_READ_ROLES,
  requireLinkedCustomerId,
  requireRoles,
} from '../middleware/rbac.js';

const accountListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  status: z.enum(['ACTIVE', 'FROZEN', 'CLOSED']).optional(),
  currencyCode: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .optional(),
  customerId: z.string().uuid().optional(),
});

const accountIdParamSchema = z.object({
  accountId: z.string().uuid(),
});

const ledgerEntriesQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  direction: z.enum(['DEBIT', 'CREDIT']).optional(),
});

export function createAccountsRouter(prisma: PrismaClient, config: BackendConfig): Router {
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
      const query = accountListQuerySchema.parse(req.query);
      const isPrivileged = PRIVILEGED_READ_ROLES.includes(auth.role);

      if (!isPrivileged && query.customerId && query.customerId !== auth.customerId) {
        throw new ForbiddenError('Customers cannot query accounts belonging to another customer');
      }

      const effectiveCustomerId = isPrivileged ? query.customerId : requireLinkedCustomerId(auth);
      const where: Prisma.FinancialAccountWhereInput = {
        ...(effectiveCustomerId !== undefined ? { customerId: effectiveCustomerId } : {}),
        ...(query.status !== undefined ? { status: query.status } : {}),
        ...(query.currencyCode !== undefined ? { currencyCode: query.currencyCode } : {}),
      };

      const skip = (query.page - 1) * query.limit;
      const [items, total] = await Promise.all([
        prisma.financialAccount.findMany({
          where,
          skip,
          take: query.limit,
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            accountNumber: true,
            customerId: true,
            accountType: true,
            normalBalance: true,
            currencyCode: true,
            status: true,
            createdAt: true,
            updatedAt: true,
          },
        }),
        prisma.financialAccount.count({ where }),
      ]);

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

  router.get(
    '/:accountId',
    requireAuth,
    requireRoles('CUSTOMER', 'SUPPORT', 'RISK_ANALYST', 'ADMIN'),
    asyncHandler(async (req, res) => {
      const auth = req.auth;
      if (!auth) {
        return;
      }
      const { accountId } = accountIdParamSchema.parse(req.params);
      const account = await prisma.financialAccount.findUnique({
        where: { id: accountId },
        select: {
          id: true,
          accountNumber: true,
          customerId: true,
          accountType: true,
          normalBalance: true,
          currencyCode: true,
          status: true,
          createdAt: true,
          updatedAt: true,
          currency: { select: { code: true, name: true, minorUnits: true } },
        },
      });

      if (!account) {
        throw new NotFoundError('Financial account not found');
      }

      assertCustomerOwnershipOrPrivileged(auth, account.customerId);

      const balances = await getAccountBalances(prisma, account.id);

      res.status(200).json({
        data: {
          account,
          balances: {
            ledgerBalanceMinor: balances.ledgerBalanceMinor.toString(),
            activeHoldsMinor: balances.activeHoldsMinor.toString(),
            availableBalanceMinor: balances.availableBalanceMinor.toString(),
          },
        },
      });
    }),
  );

  router.get(
    '/:accountId/ledger-entries',
    requireAuth,
    requireRoles('CUSTOMER', 'SUPPORT', 'RISK_ANALYST', 'ADMIN'),
    asyncHandler(async (req, res) => {
      const auth = req.auth;
      if (!auth) {
        return;
      }
      const { accountId } = accountIdParamSchema.parse(req.params);
      const query = ledgerEntriesQuerySchema.parse(req.query);

      const account = await prisma.financialAccount.findUnique({
        where: { id: accountId },
        select: { id: true, customerId: true },
      });

      if (!account) {
        throw new NotFoundError('Financial account not found');
      }

      assertCustomerOwnershipOrPrivileged(auth, account.customerId);

      const where: Prisma.LedgerEntryWhereInput = {
        accountId: account.id,
        ...(query.direction !== undefined ? { direction: query.direction } : {}),
      };

      const skip = (query.page - 1) * query.limit;
      const [rawItems, total] = await Promise.all([
        prisma.ledgerEntry.findMany({
          where,
          skip,
          take: query.limit,
          orderBy: [{ postedAt: 'desc' }, { lineNumber: 'asc' }],
          select: {
            id: true,
            journalId: true,
            accountId: true,
            direction: true,
            amountMinor: true,
            currencyCode: true,
            lineNumber: true,
            postedAt: true,
            journal: {
              select: {
                referenceId: true,
                journalType: true,
                status: true,
                description: true,
              },
            },
          },
        }),
        prisma.ledgerEntry.count({ where }),
      ]);

      const items = rawItems.map((entry) => ({
        ...entry,
        amountMinor: entry.amountMinor.toString(),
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
