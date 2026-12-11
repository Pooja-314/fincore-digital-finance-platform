import { type NextFunction, type Request, type Response } from 'express';
import { Prisma } from '@prisma/client';
import { ZodError } from 'zod';
import { AppError } from '../lib/errors.js';
import { logEvent } from '../lib/logger.js';
import { toLoggablePath } from './request-logger.js';

/** Returns up to five "at ..." frames, without the message that heads a stack trace. */
function stackFrames(err: Error): string[] {
  return (err.stack ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /^at .*:\d+:\d+\)?$/.test(line))
    .slice(0, 5);
}

export function notFoundHandler(req: Request, res: Response): void {
  res.status(404).json({
    error: {
      code: 'NOT_FOUND',
      message: `Route ${req.method} ${req.originalUrl} not found`,
      correlationId: req.correlationId,
    },
  });
}

export function errorHandler(err: unknown, req: Request, res: Response, _next: NextFunction): void {
  const correlationId = req.correlationId;

  if (err instanceof AppError) {
    res.status(err.statusCode).json({
      error: {
        code: err.code,
        message: err.message,
        correlationId,
        ...(err.details !== undefined ? { details: err.details } : {}),
      },
    });
    return;
  }

  if (err instanceof ZodError) {
    res.status(400).json({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Request validation failed',
        correlationId,
        details: err.issues.map((issue) => ({
          path: issue.path.join('.'),
          message: issue.message,
        })),
      },
    });
    return;
  }

  if (err instanceof SyntaxError && 'body' in err) {
    res.status(400).json({
      error: {
        code: 'INVALID_JSON',
        message: 'Malformed JSON request body',
        correlationId,
      },
    });
    return;
  }

  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    if (err.code === 'P2002') {
      res.status(409).json({
        error: {
          code: 'CONFLICT',
          message: 'A record with the provided unique identifier already exists',
          correlationId,
        },
      });
      return;
    }
    if (err.code === 'P2025') {
      res.status(404).json({
        error: {
          code: 'NOT_FOUND',
          message: 'Requested resource was not found',
          correlationId,
        },
      });
      return;
    }
  }

  logEvent('error', 'unhandled_api_error', {
    correlationId,
    method: req.method,
    path: toLoggablePath(req.originalUrl),
    errorName: err instanceof Error ? err.name : 'UnknownError',
    // Messages are not logged: Prisma errors can embed query arguments, including
    // password hashes, emails and amounts. The stack's frames are enough to locate a fault.
    errorCode: err instanceof Prisma.PrismaClientKnownRequestError ? err.code : undefined,
    stackFrames: err instanceof Error ? stackFrames(err) : undefined,
  });

  res.status(500).json({
    error: {
      code: 'INTERNAL_SERVER_ERROR',
      message: 'An unexpected internal error occurred',
      correlationId,
    },
  });
}
