import { type NextFunction, type Request, type Response } from 'express';
import { logEvent } from '../lib/logger.js';

const PROBE_PATHS = new Set(['/health', '/ready']);
const SAFE_SEGMENT = /^[a-z][a-z_-]{0,39}$|^v\d$/;

/**
 * Reduces a URL to its route shape for logging. The query string is dropped, and any path
 * segment that is not a plain lowercase word (IDs, emails, tokens) is replaced.
 */
export function toLoggablePath(url: string): string {
  const path = url.split(/[?#]/, 1)[0] ?? '';
  return path
    .split('/')
    .slice(0, 12)
    .map((segment) => (segment === '' || SAFE_SEGMENT.test(segment) ? segment : ':value'))
    .join('/');
}

/**
 * Writes one structured line per request. Deliberately logs no headers, bodies, query
 * strings, amounts, account IDs, emails or IP addresses.
 */
export function requestLogger(req: Request, res: Response, next: NextFunction): void {
  const startedAt = process.hrtime.bigint();

  res.once('close', () => {
    const completed = res.writableFinished;
    if (completed && res.statusCode < 400 && PROBE_PATHS.has(req.path)) {
      return;
    }
    const level = res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info';
    logEvent(level, 'http_request', {
      correlationId: req.correlationId,
      method: req.method,
      path: toLoggablePath(req.originalUrl),
      statusCode: res.statusCode,
      durationMs: Math.round(Number(process.hrtime.bigint() - startedAt) / 1e6),
      userId: req.auth?.userId ?? null,
      role: req.auth?.role ?? null,
      replayed: res.getHeader('X-Idempotency-Replayed') === 'true',
      ...(completed ? {} : { aborted: true }),
    });
  });

  next();
}
