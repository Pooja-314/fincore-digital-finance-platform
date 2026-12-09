import { type Request, type RequestHandler, type Response } from 'express';
import { Prisma, type PrismaClient } from '@prisma/client';
import { asyncHandler } from '../lib/async-handler.js';
import { hashRequestPayload } from '../lib/crypto.js';
import { AppError, ConflictError, UnauthorizedError, ValidationError } from '../lib/errors.js';

const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
const IDEMPOTENCY_LOCK_MS = 30 * 1000;

const FORBIDDEN_CACHE_KEYS = new Set(['accesstoken', 'refreshtoken', 'password', 'passwordhash']);

function containsSensitiveCredentials(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some((item) => containsSensitiveCredentials(item));
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_CACHE_KEYS.has(key.toLowerCase())) {
        return true;
      }
      if (containsSensitiveCredentials(val)) {
        return true;
      }
    }
  }
  return false;
}

export interface IdempotentHandlerResult {
  statusCode: number;
  body: Prisma.InputJsonValue;
}

export interface IdempotencyOptions {
  required?: boolean;
  /**
   * Optional persistence hook override for testing persistence-failure handling cleanly.
   */
  persistCompletion?: (
    prisma: PrismaClient,
    recordId: string,
    result: IdempotentHandlerResult,
  ) => Promise<void>;
}

async function defaultPersistCompletion(
  prisma: PrismaClient,
  recordId: string,
  result: IdempotentHandlerResult,
): Promise<void> {
  await prisma.idempotencyKey.update({
    where: { id: recordId },
    data: {
      status: 'COMPLETED',
      responseStatusCode: result.statusCode,
      responseBody: result.body,
      lockedUntil: null,
    },
  });
}

/**
 * Wraps an authenticated write route handler with durable PostgreSQL-backed idempotency.
 *
 * Guarantees:
 * 1. Requires an authenticated principal (never shares an anonymous scope across callers).
 * 2. Refuses to cache responses containing plaintext bearer tokens or password fields.
 * 3. Awaits durable persistence of COMPLETED status & response body BEFORE sending HTTP response;
 *    persistence failures are never silently swallowed.
 * 4. Enforces request-payload SHA-256 hash matching (409 IDEMPOTENCY_CONFLICT on mismatch).
 * 5. Blocks concurrent in-flight duplicates (409 IDEMPOTENCY_IN_PROGRESS while lockedUntil > now).
 * 6. Safely recovers FAILED records and expired IN_PROGRESS records (lockedUntil <= now)
 *    using an atomic conditional UPDATE so only one caller can reclaim the key.
 */
export function withIdempotency(
  prisma: PrismaClient,
  handler: (req: Request, res: Response) => Promise<IdempotentHandlerResult>,
  options: IdempotencyOptions = {},
): RequestHandler {
  const persistCompletion = options.persistCompletion ?? defaultPersistCompletion;

  return asyncHandler(async (req, res) => {
    const rawKey = req.header('idempotency-key');
    if (!rawKey) {
      if (options.required) {
        throw new ValidationError('Idempotency-Key header is required for this operation');
      }
      const result = await handler(req, res);
      res.status(result.statusCode).json(result.body);
      return;
    }

    if (!req.auth) {
      throw new UnauthorizedError(
        'Authenticated identity is required for idempotent write operations',
      );
    }

    const key = rawKey.trim();
    if (key.length < 8 || key.length > 160) {
      throw new ValidationError('Idempotency-Key header must be between 8 and 160 characters');
    }

    const scope = `user:${req.auth.userId}:${req.method}:${req.baseUrl}${req.path}`.slice(0, 120);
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
      if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002')) {
        throw err;
      }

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

      const isExpiredInProgress =
        existing.status === 'IN_PROGRESS' &&
        (existing.lockedUntil === null || existing.lockedUntil.getTime() <= now.getTime());
      const isRetryableFailed = existing.status === 'FAILED';

      if (!isExpiredInProgress && !isRetryableFailed) {
        throw new ConflictError(
          'A request with this Idempotency-Key is already in progress',
          'IDEMPOTENCY_IN_PROGRESS',
        );
      }

      // Atomic conditional reclaim so only one caller can recover a FAILED or expired IN_PROGRESS key.
      const reclaimed = await prisma.idempotencyKey.updateMany({
        where: {
          id: existing.id,
          status: existing.status,
          lockedUntil: existing.lockedUntil,
        },
        data: {
          status: 'IN_PROGRESS',
          lockedUntil,
          expiresAt,
          responseStatusCode: null,
          responseBody: Prisma.DbNull,
        },
      });

      if (reclaimed.count !== 1) {
        throw new ConflictError(
          'A request with this Idempotency-Key is already in progress',
          'IDEMPOTENCY_IN_PROGRESS',
        );
      }

      recordId = existing.id;
    }

    let result: IdempotentHandlerResult;
    try {
      result = await handler(req, res);
    } catch (err) {
      await prisma.idempotencyKey.update({
        where: { id: recordId },
        data: {
          status: 'FAILED',
          lockedUntil: null,
        },
      });
      throw err;
    }

    if (containsSensitiveCredentials(result.body)) {
      await prisma.idempotencyKey.update({
        where: { id: recordId },
        data: {
          status: 'FAILED',
          lockedUntil: null,
        },
      });
      throw new AppError(
        500,
        'IDEMPOTENCY_SENSITIVE_RESPONSE_BLOCKED',
        'Sensitive authentication responses cannot be cached in idempotency records',
      );
    }

    // Durable persistence MUST succeed before the HTTP response is returned to the client.
    try {
      await persistCompletion(prisma, recordId, result);
    } catch {
      await prisma.idempotencyKey
        .update({
          where: { id: recordId },
          data: { status: 'FAILED', lockedUntil: null },
        })
        .catch(() => {
          // If the database itself is unreachable, still surface 500 rather than claiming completion.
        });
      throw new AppError(
        500,
        'IDEMPOTENCY_PERSISTENCE_FAILED',
        'Failed to durably persist idempotent response',
      );
    }

    res.status(result.statusCode).json(result.body);
  });
}
