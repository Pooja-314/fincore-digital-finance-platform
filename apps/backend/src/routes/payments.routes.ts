import { Router } from 'express';
import { type Prisma, type PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { type BackendConfig } from '../config/env.js';
import { asyncHandler } from '../lib/async-handler.js';
import { NotFoundError, ValidationError } from '../lib/errors.js';
import { createRequireAuth } from '../middleware/auth.js';
import {
  assertCustomerOwnershipOrPrivileged,
  PRIVILEGED_READ_ROLES,
  requireLinkedCustomerId,
  requireRoles,
} from '../middleware/rbac.js';
import { type PaymentProviderAdapter } from '../payments/provider.interface.js';
import { initiatePayment } from '../services/payment.service.js';

const createPaymentSchema = z
  .object({
    accountId: z.string().uuid(),
    amountMinor: z
      .string()
      .regex(/^[1-9]\d{0,17}$/, 'amountMinor must be a strictly positive base-10 integer string'),
    currencyCode: z.string().regex(/^[A-Z]{3}$/),
    description: z.string().trim().min(1).max(500).default('Sandbox wallet deposit'),
    simulateFailure: z.boolean().optional(),
  })
  .strict();

const listPaymentsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  status: z
    .enum(['CREATED', 'PENDING', 'PROCESSING', 'SUCCEEDED', 'FAILED', 'CANCELLED'])
    .optional(),
});

const paymentIdParamSchema = z.object({
  paymentId: z.string().uuid(),
});

export function createPaymentsRouter(
  prisma: PrismaClient,
  config: BackendConfig,
  provider: PaymentProviderAdapter,
): Router {
  const router = Router();
  const requireAuth = createRequireAuth(prisma, config);

  router.post(
    '/',
    requireAuth,
    requireRoles('CUSTOMER', 'ADMIN'),
    asyncHandler(async (req, res) => {
      const auth = req.auth;
      if (!auth) {
        return;
      }

      const rawKey = req.header('idempotency-key');
      if (!rawKey) {
        throw new ValidationError('Idempotency-Key header is required for payments');
      }
      const idempotencyKey = rawKey.trim();
      if (idempotencyKey.length < 8 || idempotencyKey.length > 160) {
        throw new ValidationError('Idempotency-Key header must be between 8 and 160 characters');
      }

      const body = createPaymentSchema.parse(req.body);
      const result = await initiatePayment(prisma, provider, {
        auth,
        idempotencyKey,
        accountId: body.accountId,
        amountMinor: BigInt(body.amountMinor),
        currencyCode: body.currencyCode,
        description: body.description,
        correlationId: req.correlationId,
        simulateFailure: body.simulateFailure,
      });

      if (result.replayed) {
        res.setHeader('X-Idempotency-Replayed', 'true');
      }
      res.status(result.statusCode).json(result.body);
    }),
  );

  router.get(
    '/',
    requireAuth,
    requireRoles('CUSTOMER', 'SUPPORT', 'RISK_ANALYST', 'ADMIN'),
    asyncHandler(async (req, res) => {
      const auth = req.auth;
      if (!auth) {
        return;
      }
      const query = listPaymentsQuerySchema.parse(req.query);
      const isPrivileged = PRIVILEGED_READ_ROLES.includes(auth.role);

      const where: Prisma.PaymentWhereInput = {
        ...(!isPrivileged ? { account: { customerId: requireLinkedCustomerId(auth) } } : {}),
        ...(query.status !== undefined ? { status: query.status } : {}),
      };

      const skip = (query.page - 1) * query.limit;
      const [rawItems, total] = await Promise.all([
        prisma.payment.findMany({
          where,
          skip,
          take: query.limit,
          orderBy: { createdAt: 'desc' },
          // Explicit public projection: never spread a raw Prisma payment row.
          select: {
            id: true,
            referenceId: true,
            accountId: true,
            providerName: true,
            providerReference: true,
            amountMinor: true,
            currencyCode: true,
            status: true,
            journalId: true,
            failureReason: true,
            description: true,
            correlationId: true,
            createdAt: true,
          },
        }),
        prisma.payment.count({ where }),
      ]);

      const items = rawItems.map((p) => ({
        id: p.id,
        referenceId: p.referenceId,
        accountId: p.accountId,
        providerName: p.providerName,
        providerMode: 'MOCK_SANDBOX' as const,
        providerReference: p.providerReference,
        amountMinor: p.amountMinor.toString(),
        currencyCode: p.currencyCode,
        status: p.status,
        journalId: p.journalId,
        failureReason: p.failureReason,
        description: p.description,
        correlationId: p.correlationId,
        createdAt: p.createdAt.toISOString(),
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

  router.get(
    '/:paymentId',
    requireAuth,
    requireRoles('CUSTOMER', 'SUPPORT', 'RISK_ANALYST', 'ADMIN'),
    asyncHandler(async (req, res) => {
      const auth = req.auth;
      if (!auth) {
        return;
      }
      const { paymentId } = paymentIdParamSchema.parse(req.params);
      const payment = await prisma.payment.findUnique({
        where: { id: paymentId },
        include: { account: { select: { customerId: true } } },
      });

      if (!payment) {
        throw new NotFoundError('Payment not found');
      }

      assertCustomerOwnershipOrPrivileged(auth, payment.account.customerId);

      res.status(200).json({
        data: {
          payment: {
            id: payment.id,
            referenceId: payment.referenceId,
            accountId: payment.accountId,
            providerName: payment.providerName,
            providerMode: 'MOCK_SANDBOX',
            providerReference: payment.providerReference,
            amountMinor: payment.amountMinor.toString(),
            currencyCode: payment.currencyCode,
            status: payment.status,
            journalId: payment.journalId,
            failureReason: payment.failureReason,
            description: payment.description,
            correlationId: payment.correlationId,
            createdAt: payment.createdAt.toISOString(),
          },
        },
      });
    }),
  );

  return router;
}
