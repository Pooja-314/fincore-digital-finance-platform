import { randomUUID } from 'node:crypto';
import { type NextFunction, type Request, type Response } from 'express';

export function correlationIdMiddleware(req: Request, res: Response, next: NextFunction): void {
  const incoming = req.header('x-correlation-id') ?? req.header('x-request-id');
  const correlationId =
    incoming && incoming.trim().length > 0 && incoming.trim().length <= 120
      ? incoming.trim()
      : randomUUID();
  req.correlationId = correlationId;
  res.setHeader('X-Correlation-Id', correlationId);
  next();
}
