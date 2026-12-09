import { type RequestHandler, type Response } from 'express';
import { Prisma, type PrismaClient } from '@prisma/client';
import { asyncHandler } from '../lib/async-handler.js';
import { hashRequestPayload } from '../lib/crypto.js';
import { ConflictError, ValidationError } from '../lib/errors.js';

const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
const IDEMPOTENCY_LOCK_MS = 30 * 1000;

export function createIdempotencyMiddleware(
  prisma: PrismaClient,
  options: { required?: boolean } = {},
): RequestHandler {
  return asyncHandler(async (req, res, next) => {
    const rawKey = req.header('idempotency-key');
    if (!rawKey) {
      if (options.required) {
        throw new ValidationError('Idempotency-Key header is required for this operation');
      }
      next();
      return;
    }

    const key = rawKey.trim();
    if (key.length < 8 || key.length > 160) {
      throw new ValidationError('Idempotency-Key header must be between 8 and 160 characters');
    }

    const actorScope = req.auth ? `user:${req.auth.userId}` : 'anonymous';
    const scope = `${actorScope}:${req.method}:${req.baseUrl}${req.path}`.slice(0, 120);
    const requestHash = hashRequestPayload(req.body);
    const now = new Date();
    const lockedUntil = new Date(now.getTime() + IDEMPOTENCY_LOCK_MS);
    const expiresAt = new Date(now.getTime() + IDEMPOTENCY_TTL_MS);

    let recordId: string;
    try {
      const created = await prisma.idempotencyKey.create({
        data: {
          scope,
          key,
          requestHash,
          status: 'IN_PROGRESS',
          lockedUntil,
          expiresAt,
        },
      });
      recordId = created.id;
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const existing = await prisma.idempotencyKey.findUnique({
          where: { scope_key: { scope, key } },
        });
        if (!existing) {
          throw new ConflictError('Idempotency conflict detected', 'IDEMPOTENCY_CONFLICT');
        }
        if (existing.requestHash !== requestHash) {
          throw new ConflictError(
            'Idempotency-Key was already used with a different request payload',
            'IDEMPOTENCY_CONFLICT',
          );
        }
        if (existing.status === 'COMPLETED' && existing.responseStatusCode !== null) {
          res.setHeader('X-Idempotency-Replayed', 'true');
          res.status(existing.responseStatusCode).json(existing.responseBody);
          return;
        }
        throw new ConflictError(
          'A request with this Idempotency-Key is already in progress',
          'IDEMPOTENCY_IN_PROGRESS',
        );
      }
      throw err;
    }

    const originalJson = res.json.bind(res);
    res.json = ((body: unknown): Response => {
      const statusCode = res.statusCode;
      const status = statusCode >= 500 ? 'FAILED' : 'COMPLETED';
      void prisma.idempotencyKey
        .update({
          where: { id: recordId },
          data: {
            status,
            responseStatusCode: statusCode,
            responseBody: body as Prisma.InputJsonValue,
            lockedUntil: null,
          },
        })
        .catch(() => {
          // Best-effort persistence on response serialization; never crash response stream.
        });
      return originalJson(body);
    }) as Response['json'];

    next();
  });
}
