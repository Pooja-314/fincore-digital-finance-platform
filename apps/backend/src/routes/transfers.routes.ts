import { Router } from 'express';
import { type PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { type BackendConfig } from '../config/env.js';
import { asyncHandler } from '../lib/async-handler.js';
import { ForbiddenError, NotFoundError, ValidationError } from '../lib/errors.js';
import { createRequireAuth } from '../middleware/auth.js';
import {
  PRIVILEGED_READ_ROLES,
  requireLinkedCustomerId,
  requireRoles,
} from '../middleware/rbac.js';
import { executeTransfer, reverseTransfer } from '../services/transfer.service.js';

const createTransferSchema = z
  .object({
    sourceAccountId: z.string().uuid(),
    destinationAccountId: z.string().uuid(),
    amountMinor: z
      .string()
      .regex(/^[1-9]\d{0,17}$/, 'amountMinor must be a strictly positive base-10 integer string'),
    currencyCode: z.string().regex(/^[A-Z]{3}$/, 'currencyCode must be a 3-letter ISO-4217 code'),
    description: z.string().trim().min(1).max(500).default('Wallet transfer'),
  })
  .strict();

const transferIdParamSchema = z.object({
  transferId: z.string().uuid(),
});

const reverseTransferSchema = z
  .object({
    reason: z.string().trim().min(3).max(300),
  })
  .strict();

export function createTransfersRouter(prisma: PrismaClient, config: BackendConfig): Router {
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

      const rawIdemKey = req.header('idempotency-key');
      if (!rawIdemKey) {
        throw new ValidationError('Idempotency-Key header is required for transfers');
      }
      const idempotencyKey = rawIdemKey.trim();
      if (idempotencyKey.length < 8 || idempotencyKey.length > 160) {
        throw new ValidationError('Idempotency-Key header must be between 8 and 160 characters');
      }

      const body = createTransferSchema.parse(req.body);
      const amountMinor = BigInt(body.amountMinor);

      const result = await executeTransfer(prisma, {
        auth,
        idempotencyKey,
        sourceAccountId: body.sourceAccountId,
        destinationAccountId: body.destinationAccountId,
        amountMinor,
        currencyCode: body.currencyCode,
        description: body.description,
        correlationId: req.correlationId,
      });

      if (result.replayed) {
        res.setHeader('X-Idempotency-Replayed', 'true');
      }
      res.status(result.statusCode).json(result.body);
    }),
  );

  router.get(
    '/:transferId',
    requireAuth,
    requireRoles('CUSTOMER', 'SUPPORT', 'RISK_ANALYST', 'ADMIN'),
    asyncHandler(async (req, res) => {
      const auth = req.auth;
      if (!auth) {
        return;
      }
      const ownCustomerId = PRIVILEGED_READ_ROLES.includes(auth.role)
        ? undefined
        : requireLinkedCustomerId(auth);
      const { transferId } = transferIdParamSchema.parse(req.params);

      const transfer = await prisma.transfer.findUnique({
        where: { id: transferId },
        include: {
          sourceAccount: { select: { customerId: true } },
          destinationAccount: { select: { customerId: true } },
        },
      });
      if (!transfer) {
        throw new NotFoundError('Transfer not found');
      }
      // Either party to the transfer may read it.
      if (
        ownCustomerId !== undefined &&
        transfer.sourceAccount.customerId !== ownCustomerId &&
        transfer.destinationAccount.customerId !== ownCustomerId
      ) {
        throw new ForbiddenError('You are not authorized to access this transfer');
      }

      res.status(200).json({
        data: {
          transfer: {
            id: transfer.id,
            referenceId: transfer.referenceId,
            sourceAccountId: transfer.sourceAccountId,
            destinationAccountId: transfer.destinationAccountId,
            amountMinor: transfer.amountMinor.toString(),
            currencyCode: transfer.currencyCode,
            status: transfer.status,
            journalId: transfer.journalId,
            reversalJournalId: transfer.reversalJournalId,
            description: transfer.description,
            correlationId: transfer.correlationId,
            createdAt: transfer.createdAt.toISOString(),
          },
        },
      });
    }),
  );

  router.post(
    '/:transferId/reverse',
    requireAuth,
    requireRoles('ADMIN'),
    asyncHandler(async (req, res) => {
      const auth = req.auth;
      if (!auth) {
        return;
      }

      const { transferId } = transferIdParamSchema.parse(req.params);
      const { reason } = reverseTransferSchema.parse(req.body);

      const rawIdemKey = req.header('idempotency-key');
      let idempotencyKey: string | undefined;
      if (rawIdemKey !== undefined) {
        const trimmed = rawIdemKey.trim();
        if (trimmed.length < 8 || trimmed.length > 160) {
          throw new ValidationError('Idempotency-Key header must be between 8 and 160 characters');
        }
        idempotencyKey = trimmed;
      }

      const result = await reverseTransfer(prisma, {
        auth,
        transferId,
        reason,
        correlationId: req.correlationId,
        idempotencyKey,
      });

      if (result.replayed) {
        res.setHeader('X-Idempotency-Replayed', 'true');
      }
      res.status(200).json(result.body);
    }),
  );

  return router;
}
