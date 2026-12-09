import cors from 'cors';
import express, { type Express } from 'express';
import helmet from 'helmet';
import { type PrismaClient } from '@prisma/client';
import { type BackendConfig } from './config/env.js';
import { asyncHandler } from './lib/async-handler.js';
import { correlationIdMiddleware } from './middleware/correlation-id.js';
import { errorHandler, notFoundHandler } from './middleware/error-handler.js';
import { createAccountsRouter } from './routes/accounts.routes.js';
import { createAuthRouter } from './routes/auth.routes.js';
import { createAdminRouter, createCustomersRouter } from './routes/customers.routes.js';
import { createTransactionsRouter } from './routes/transactions.routes.js';
import { createTransfersRouter } from './routes/transfers.routes.js';

export function createApp(deps: { prisma: PrismaClient; config: BackendConfig }): Express {
  const { prisma, config } = deps;
  const app = express();

  app.disable('x-powered-by');
  app.use(helmet());
  app.use(
    cors({
      origin: config.corsOrigins,
      credentials: true,
    }),
  );
  app.use(express.json({ limit: '100kb' }));
  app.use(correlationIdMiddleware);

  // Operational health & readiness endpoints
  app.get('/health', (_req, res) => {
    res.status(200).json({
      status: 'ok',
      service: '@fincore/backend',
      timestamp: new Date().toISOString(),
    });
  });

  app.get(
    '/ready',
    asyncHandler(async (req, res) => {
      try {
        await prisma.$queryRaw`SELECT 1`;
        res.status(200).json({
          status: 'ready',
          service: '@fincore/backend',
          dependencies: { postgres: 'up' },
        });
      } catch {
        res.status(503).json({
          error: {
            code: 'SERVICE_UNAVAILABLE',
            message: 'Database readiness check failed',
            correlationId: req.correlationId,
          },
        });
      }
    }),
  );

  // Versioned REST API (/api/v1)
  app.use('/api/v1/auth', createAuthRouter(prisma, config));
  app.use('/api/v1/customers', createCustomersRouter(prisma, config));
  app.use('/api/v1/admin', createAdminRouter(prisma, config));
  app.use('/api/v1/accounts', createAccountsRouter(prisma, config));
  app.use('/api/v1/transactions', createTransactionsRouter(prisma, config));
  app.use('/api/v1/transfers', createTransfersRouter(prisma, config));

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
