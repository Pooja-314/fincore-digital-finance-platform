import { loadConfig } from './config/env.js';
import { createApp } from './app.js';
import { createPrismaClient } from './db/client.js';
import { logEvent } from './lib/logger.js';

export const BACKEND_SERVICE_BOUNDARY = {
  service: '@fincore/backend',
  runtime: 'Node.js / Express.js / Prisma ORM',
  role: 'Primary Business API & System-of-Record Writer',
} as const;

export function startServer(): void {
  const config = loadConfig();
  const prisma = createPrismaClient();
  const app = createApp({ prisma, config });

  const server = app.listen(config.BACKEND_PORT, () => {
    logEvent('info', 'backend_server_started', {
      port: config.BACKEND_PORT,
      env: config.NODE_ENV,
    });
  });

  const shutdown = (): void => {
    server.close(() => {
      void prisma.$disconnect().finally(() => {
        process.exit(0);
      });
    });
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
