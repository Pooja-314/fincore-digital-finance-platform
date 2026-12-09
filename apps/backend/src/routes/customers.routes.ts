import { Router } from 'express';
import { type PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { type BackendConfig } from '../config/env.js';
import { asyncHandler } from '../lib/async-handler.js';
import { ForbiddenError, NotFoundError } from '../lib/errors.js';
import { createRequireAuth } from '../middleware/auth.js';
import { withIdempotency } from '../middleware/idempotency.js';
import { requireRoles } from '../middleware/rbac.js';

const updateProfileSchema = z
  .object({
    fullName: z.string().trim().min(2).max(200),
  })
  .strict();

const paginationSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export function createCustomersRouter(prisma: PrismaClient, config: BackendConfig): Router {
  const router = Router();
  const requireAuth = createRequireAuth(prisma, config);

  router.get(
    '/me',
    requireAuth,
    requireRoles('CUSTOMER'),
    asyncHandler(async (req, res) => {
      const customerId = req.auth?.customerId;
      if (!customerId) {
        throw new ForbiddenError('No customer profile linked to this user');
      }

      const customer = await prisma.customer.findUnique({
        where: { id: customerId },
        select: {
          id: true,
          externalReference: true,
          fullName: true,
          email: true,
          status: true,
          createdAt: true,
          updatedAt: true,
        },
      });

      if (!customer) {
        throw new NotFoundError('Customer profile not found');
      }

      res.status(200).json({ data: { customer } });
    }),
  );

  router.patch(
    '/me',
    requireAuth,
    requireRoles('CUSTOMER'),
    withIdempotency(prisma, async (req) => {
      const auth = req.auth;
      const customerId = auth?.customerId;
      if (!auth || !customerId) {
        throw new ForbiddenError('No customer profile linked to this user');
      }

      const body = updateProfileSchema.parse(req.body);
      const updated = await prisma.$transaction(async (tx) => {
        const customer = await tx.customer.update({
          where: { id: customerId },
          data: { fullName: body.fullName },
          select: {
            id: true,
            externalReference: true,
            fullName: true,
            email: true,
            status: true,
            createdAt: true,
            updatedAt: true,
          },
        });

        await tx.auditEvent.create({
          data: {
            actorId: auth.userId,
            actorType: 'CUSTOMER',
            action: 'CUSTOMER_PROFILE_UPDATED',
            resourceType: 'CUSTOMER',
            resourceId: customer.id,
            correlationId: req.correlationId,
            metadata: { fieldsUpdated: ['fullName'] },
          },
        });

        return customer;
      });

      return {
        statusCode: 200,
        body: {
          data: {
            customer: {
              ...updated,
              createdAt: updated.createdAt.toISOString(),
              updatedAt: updated.updatedAt.toISOString(),
            },
          },
        },
      };
    }),
  );

  return router;
}

export function createAdminRouter(prisma: PrismaClient, config: BackendConfig): Router {
  const router = Router();
  const requireAuth = createRequireAuth(prisma, config);

  router.get(
    '/customers',
    requireAuth,
    requireRoles('ADMIN'),
    asyncHandler(async (req, res) => {
      const { page, limit } = paginationSchema.parse(req.query);
      const skip = (page - 1) * limit;

      const [items, total] = await Promise.all([
        prisma.customer.findMany({
          skip,
          take: limit,
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            externalReference: true,
            fullName: true,
            email: true,
            status: true,
            createdAt: true,
            updatedAt: true,
          },
        }),
        prisma.customer.count(),
      ]);

      res.status(200).json({
        data: { items },
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.ceil(total / limit),
        },
      });
    }),
  );

  return router;
}
