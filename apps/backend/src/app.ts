import cors from 'cors';
import express, { type Express, type Request } from 'express';
import helmet from 'helmet';
import { type PrismaClient } from '@prisma/client';
import { type BackendConfig } from './config/env.js';
import { asyncHandler } from './lib/async-handler.js';
import { correlationIdMiddleware } from './middleware/correlation-id.js';
import { errorHandler, notFoundHandler } from './middleware/error-handler.js';
import { requestLogger } from './middleware/request-logger.js';
import {
  type PaymentProviderAdapter,
  SandboxMockPaymentProvider,
} from './payments/provider.interface.js';
import { createAccountsRouter } from './routes/accounts.routes.js';
import { createAssistantRouter } from './routes/assistant.routes.js';
import { createAuthRouter } from './routes/auth.routes.js';
import { createAdminRouter, createCustomersRouter } from './routes/customers.routes.js';
import { createNotificationOpsRouter } from './routes/notification-ops.routes.js';
import { createPaymentsRouter } from './routes/payments.routes.js';
import { createReconciliationRouter } from './routes/reconciliation.routes.js';
import { createTransactionsRouter } from './routes/transactions.routes.js';
import { createTransfersRouter } from './routes/transfers.routes.js';
import { createWebhooksRouter } from './routes/webhooks.routes.js';

export function createApp(deps: {
  prisma: PrismaClient;
  config: BackendConfig;
  paymentProvider?: PaymentProviderAdapter;
}): Express {
  const { prisma, config } = deps;
  const paymentProvider =
    deps.paymentProvider ??
    new SandboxMockPaymentProvider({
      webhookSecret: config.PAYMENT_WEBHOOK_SECRET,
      replayWindowSeconds: config.PAYMENT_WEBHOOK_REPLAY_WINDOW_SECONDS,
    });
  const providerRegistry = new Map<string, PaymentProviderAdapter>([
    [paymentProvider.providerName, paymentProvider],
  ]);

  const app = express();

  app.disable('x-powered-by');
  // Validated in loadConfig: false (no proxy) or an exact hop count. Sets req.ip, which the
  // login rate limiter and audit events use as the client address.
  app.set('trust proxy', config.TRUST_PROXY);
  // First, so requests rejected by later middleware (CORS, malformed JSON) are logged too.
  app.use(correlationIdMiddleware);
  app.use(requestLogger);
  app.use(helmet());
  app.use(
    cors({
      origin: config.corsOrigins,
      credentials: true,
    }),
  );
  // Capture exact raw request bytes for HMAC-SHA256 webhook signature verification
  app.use(
    express.json({
      limit: '100kb',
      verify: (req, _res, buf) => {
        (req as Request).rawBody = buf;
      },
    }),
  );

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
  app.use('/api/v1/admin', createReconciliationRouter(prisma, config));
  app.use('/api/v1/admin', createNotificationOpsRouter(prisma, config));
  app.use('/api/v1/accounts', createAccountsRouter(prisma, config));
  app.use('/api/v1/transactions', createTransactionsRouter(prisma, config));
  app.use('/api/v1/transfers', createTransfersRouter(prisma, config));
  app.use('/api/v1/payments', createPaymentsRouter(prisma, config, paymentProvider));
  app.use('/api/v1/webhooks', createWebhooksRouter(prisma, providerRegistry));
  app.use('/api/v1/assistant', createAssistantRouter(prisma, config));

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
