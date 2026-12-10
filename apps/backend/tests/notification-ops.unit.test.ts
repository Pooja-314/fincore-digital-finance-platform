import express from 'express';
import request from 'supertest';
import { type PrismaClient, type UserRole } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config/env.js';
import { signAccessToken } from '../src/lib/jwt.js';
import { errorHandler, notFoundHandler } from '../src/middleware/error-handler.js';
import { createNotificationOpsRouter } from '../src/routes/notification-ops.routes.js';

const userId = '11111111-1111-4111-8111-111111111111';
const customerId = '22222222-2222-4222-8222-222222222222';
const config = loadConfig({
  NODE_ENV: 'test',
  LOG_LEVEL: 'error',
  DATABASE_URL: 'postgresql://fincore_user:local_test_password@127.0.0.1:1/fincore_test',
  JWT_ACCESS_SECRET: 'test_access_secret_32_characters_long_notification_ops',
  JWT_REFRESH_SECRET: 'test_refresh_secret_32_characters_long_notification_ops',
  PAYMENT_WEBHOOK_SECRET: 'test_webhook_signing_secret_at_least_32_chars_notify_ops',
});

let userRole: UserRole = 'ADMIN';
const findUser = vi.fn();
const findDeadLetters = vi.fn();
const countDeadLetters = vi.fn();
const prisma = {
  authUser: { findUnique: findUser },
  notificationOutbox: { findMany: findDeadLetters, count: countDeadLetters },
} as unknown as PrismaClient;
const app = express();
app.use('/api/v1/admin', createNotificationOpsRouter(prisma, config));
app.use(notFoundHandler);
app.use(errorHandler);

function tokenFor(role: UserRole): string {
  return signAccessToken({ userId, role, customerId }, config.JWT_ACCESS_SECRET, '15m').token;
}

describe('notification dead-letter route without a database', () => {
  beforeEach(() => {
    userRole = 'ADMIN';
    findUser.mockReset().mockImplementation(() => ({
      id: userId,
      email: 'staff@fincore.example',
      role: userRole,
      customerId: null,
      isActive: true,
    }));
    findDeadLetters.mockReset().mockResolvedValue([
      {
        id: '33333333-3333-4333-8333-333333333333',
        eventType: 'PAYMENT_FAILED',
        channel: 'EMAIL',
        recipientAccountId: '44444444-4444-4444-8444-444444444444',
        resourceType: 'PAYMENT',
        resourceId: 'PAY-SYNTHETIC-1',
        attemptCount: 3,
        maxAttempts: 3,
        deadLetteredAt: new Date('2026-12-10T00:00:00Z'),
        createdAt: new Date('2026-12-09T00:00:00Z'),
        updatedAt: new Date('2026-12-10T00:00:00Z'),
        correlationId: 'corr-synthetic-1',
      },
    ]);
    countDeadLetters.mockReset().mockResolvedValue(1);
  });

  it('requires a current authenticated staff role', async () => {
    await request(app).get('/api/v1/admin/notifications/dead-letters').expect(401);
    userRole = 'CUSTOMER';
    await request(app)
      .get('/api/v1/admin/notifications/dead-letters')
      .set('Authorization', `Bearer ${tokenFor('CUSTOMER')}`)
      .expect(403);
    expect(findDeadLetters).not.toHaveBeenCalled();
  });

  it('returns a bounded metadata projection without raw provider errors', async () => {
    const response = await request(app)
      .get('/api/v1/admin/notifications/dead-letters?limit=1')
      .set('Authorization', `Bearer ${tokenFor('ADMIN')}`)
      .expect(200);
    const body = response.body as unknown as { data: { items: Record<string, unknown>[] } };

    expect(body.data.items[0]).not.toHaveProperty('lastError');
    expect(body.data.items[0]).not.toHaveProperty('payload');
    expect(body.data.items[0]).not.toHaveProperty('deduplicationKey');
    const query = findDeadLetters.mock.calls[0]?.[0] as unknown as {
      where: { deadLetteredAt: { not: null } };
      skip: number;
      take: number;
      select: Record<string, unknown>;
    };
    expect(query).toMatchObject({ where: { deadLetteredAt: { not: null } }, skip: 0, take: 1 });
    expect(query.select).not.toHaveProperty('lastError');
    expect(query.select).not.toHaveProperty('payload');
  });

  it('rejects page offsets beyond the configured cap before querying records', async () => {
    await request(app)
      .get('/api/v1/admin/notifications/dead-letters?page=10001')
      .set('Authorization', `Bearer ${tokenFor('ADMIN')}`)
      .expect(400);
    expect(findDeadLetters).not.toHaveBeenCalled();
    expect(countDeadLetters).not.toHaveBeenCalled();
  });
});
