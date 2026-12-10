import { loadConfig } from './config/env.js';
import { createApp } from './app.js';
import { createPrismaClient } from './db/client.js';
import { logEvent } from './lib/logger.js';
import { MockNotificationAdapter } from './notifications/notification.service.js';
import { NotificationWorker } from './notifications/notification.worker.js';

export const BACKEND_SERVICE_BOUNDARY = {
  service: '@fincore/backend',
  runtime: 'Node.js / Express.js / Prisma ORM',
  role: 'Primary Business API & System-of-Record Writer',
} as const;

export function startServer(): void {
  const config = loadConfig();
  const prisma = createPrismaClient();
  const app = createApp({ prisma, config });

  // Delivery is intentionally in-process and PostgreSQL-backed. No Redis dependency
  // is introduced because the outbox + SKIP LOCKED lease is already durable.
  const notificationWorker = config.NOTIFICATION_WORKER_ENABLED
    ? new NotificationWorker(prisma, new MockNotificationAdapter(), {
        pollIntervalMs: config.NOTIFICATION_WORKER_POLL_INTERVAL_MS,
        batchSize: config.NOTIFICATION_WORKER_BATCH_SIZE,
        leaseMs: config.NOTIFICATION_WORKER_LEASE_MS,
        backoffBaseMs: config.NOTIFICATION_WORKER_BACKOFF_BASE_MS,
        backoffMaxMs: config.NOTIFICATION_WORKER_BACKOFF_MAX_MS,
        deliveryTimeoutMs: config.NOTIFICATION_WORKER_DELIVERY_TIMEOUT_MS,
      })
    : null;

  const server = app.listen(config.BACKEND_PORT, () => {
    notificationWorker?.start();
    logEvent('info', 'backend_server_started', {
      port: config.BACKEND_PORT,
      env: config.NODE_ENV,
      notificationWorker: notificationWorker !== null,
    });
  });

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logEvent('info', 'backend_shutdown_started', { signal });

    void (async () => {
      try {
        if (notificationWorker !== null) {
          await notificationWorker.stop();
        }
        await new Promise<void>((resolve) => {
          server.close(() => {
            resolve();
          });
        });
        await prisma.$disconnect();
      } catch (err) {
        logEvent('error', 'backend_shutdown_failed', {
          error: err instanceof Error ? err.message.slice(0, 200) : 'Unknown shutdown error',
        });
      } finally {
        process.exit(0);
      }
    })();
  };

  process.on('SIGINT', () => {
    shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    shutdown('SIGTERM');
  });
}
