import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/env.js';
import { createPrismaClient } from '../src/db/client.js';
import { signAccessToken } from '../src/lib/jwt.js';
import { correlationIdMiddleware } from '../src/middleware/correlation-id.js';
import { errorHandler, notFoundHandler } from '../src/middleware/error-handler.js';
import { createNotificationOpsRouter } from '../src/routes/notification-ops.routes.js';
import { assertTestDatabase, requireTestDatabaseUrl } from './helpers/test-database.js';

const DATABASE_URL = requireTestDatabaseUrl();
const config = loadConfig({
  NODE_ENV: 'test',
  LOG_LEVEL: 'error',
  DATABASE_URL,
  JWT_ACCESS_SECRET: 'test_access_secret_32_characters_long_notification_ops',
  JWT_REFRESH_SECRET: 'test_refresh_secret_32_characters_long_notification_ops',
  PAYMENT_WEBHOOK_SECRET: 'test_webhook_signing_secret_at_least_32_chars_notify_ops',
});
const prisma = createPrismaClient();
const app = express();
app.use(correlationIdMiddleware);
app.use('/api/v1/admin', createNotificationOpsRouter(prisma, config));
app.use(notFoundHandler);
app.use(errorHandler);

describe('notification dead-letter operations endpoint', () => {
  let adminToken: string;
  let customerToken: string;
  let accountId: string;
  let customerId: string;
  let adminId: string;
  let customerUserId: string;
  let deadLetterId: string;
  let retryingId: string;

  beforeAll(async () => {
    await prisma.$connect();
    await assertTestDatabase(prisma);
    await prisma.currency.upsert({
      where: { code: 'USD' },
      update: {},
      create: { code: 'USD', name: 'US Dollar', minorUnits: 2 },
    });
    const suffix = `${String(Date.now())}-${Math.random().toString(16).slice(2)}`;
    const customer = await prisma.customer.create({
      data: {
        externalReference: `NOTIFY-OPS-${suffix}`,
        fullName: 'Notification Ops Test',
        email: `notify-ops-${suffix}@fincore.example`,
      },
    });
    customerId = customer.id;
    const [admin, customerUser] = await Promise.all([
      prisma.authUser.create({
        data: {
          email: `notify-ops-admin-${suffix}@fincore.example`,
          passwordHash: 'test',
          role: 'ADMIN',
        },
      }),
      prisma.authUser.create({
        data: {
          email: `notify-ops-customer-${suffix}@fincore.example`,
          passwordHash: 'test',
          role: 'CUSTOMER',
          customerId,
        },
      }),
    ]);
    adminId = admin.id;
    customerUserId = customerUser.id;
    adminToken = signAccessToken(
      { userId: admin.id, role: 'ADMIN', customerId: null },
      config.JWT_ACCESS_SECRET,
      '15m',
    ).token;
    customerToken = signAccessToken(
      { userId: customerUser.id, role: 'CUSTOMER', customerId },
      config.JWT_ACCESS_SECRET,
      '15m',
    ).token;
    const account = await prisma.financialAccount.create({
      data: {
        // Keep the generated fixture within the schema's VARCHAR(40) limit.
        accountNumber: `NOPS-${suffix}`,
        customerId,
        accountType: 'CUSTOMER_WALLET',
        normalBalance: 'CREDIT',
        currencyCode: 'USD',
      },
    });
    accountId = account.id;
    const dead = await prisma.notificationOutbox.create({
      data: {
        deduplicationKey: `notify-ops-dead-${suffix}`,
        eventType: 'PAYMENT_FAILED',
        channel: 'EMAIL',
        recipientAccountId: accountId,
        resourceType: 'PAYMENT',
        resourceId: `PAY-${suffix}`,
        status: 'FAILED',
        attemptCount: 3,
        maxAttempts: 3,
        lastError: 'provider unavailable',
        deadLetteredAt: new Date(),
        payload: { private: 'must not be returned' },
        correlationId: `corr-${suffix}`,
      },
    });
    deadLetterId = dead.id;
    const retrying = await prisma.notificationOutbox.create({
      data: {
        deduplicationKey: `notify-ops-retry-${suffix}`,
        eventType: 'PAYMENT_FAILED',
        channel: 'EMAIL',
        recipientAccountId: accountId,
        resourceType: 'PAYMENT',
        resourceId: `PAY-RETRY-${suffix}`,
        status: 'FAILED',
        attemptCount: 1,
        maxAttempts: 3,
        lastError: 'temporary failure',
        nextRetryAt: new Date(Date.now() + 60_000),
        payload: {},
        correlationId: `corr-${suffix}`,
      },
    });
    retryingId = retrying.id;
  });

  afterAll(async () => {
    if (deadLetterId) {
      await prisma.notificationOutbox.deleteMany({
        where: { id: { in: [deadLetterId, retryingId] } },
      });
      await prisma.financialAccount.deleteMany({ where: { id: accountId } });
      await prisma.authUser.deleteMany({ where: { id: { in: [adminId, customerUserId] } } });
      await prisma.customer.deleteMany({ where: { id: customerId } });
    }
    await prisma.$disconnect();
  });

  it('lists terminal dead letters only and excludes payloads and raw errors', async () => {
    const response = await request(app)
      .get('/api/v1/admin/notifications/dead-letters?limit=1')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    const body = response.body as unknown as {
      pagination: { page: number; limit: number; total: number; totalPages: number };
      data: { items: Record<string, unknown>[] };
    };
    expect(body.pagination).toMatchObject({ page: 1, limit: 1, total: 1, totalPages: 1 });
    expect(body.data.items).toHaveLength(1);
    expect(body.data.items[0]).toMatchObject({
      id: deadLetterId,
      attemptCount: 3,
      maxAttempts: 3,
    });
    expect(body.data.items[0]).not.toHaveProperty('payload');
    expect(body.data.items[0]).not.toHaveProperty('lastError');
    expect(JSON.stringify(body)).not.toContain('must not be returned');
    expect(body.data.items.some((item) => item.id === retryingId)).toBe(false);
  });

  it('requires authentication and a staff role', async () => {
    await request(app).get('/api/v1/admin/notifications/dead-letters').expect(401);
    await request(app)
      .get('/api/v1/admin/notifications/dead-letters')
      .set('Authorization', `Bearer ${customerToken}`)
      .expect(403);
  });

  it('rejects invalid pagination bounds', async () => {
    await request(app)
      .get('/api/v1/admin/notifications/dead-letters?limit=101')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(400);
    await request(app)
      .get('/api/v1/admin/notifications/dead-letters?page=10001')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(400);
  });
});
