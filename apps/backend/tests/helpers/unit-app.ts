import { type PrismaClient, type UserRole } from '@prisma/client';
import { type Express } from 'express';
import { createApp } from '../../src/app.js';
import { loadConfig } from '../../src/config/env.js';
import { signAccessToken } from '../../src/lib/jwt.js';

export const UNIT_USER_ID = '11111111-1111-4111-8111-111111111111';

const config = loadConfig({
  NODE_ENV: 'test',
  LOG_LEVEL: 'error',
  DATABASE_URL: 'postgresql://user:unused@127.0.0.1:1/fincore_test',
  JWT_ACCESS_SECRET: 'test_access_secret_32_characters_long_unit_app_01',
  JWT_REFRESH_SECRET: 'test_refresh_secret_32_characters_long_unit_app_02',
  PAYMENT_WEBHOOK_SECRET: 'test_webhook_signing_secret_at_least_32_chars_unit_app',
});

/** Builds the real Express app on a stand-in Prisma client. No database is involved. */
export function createUnitApp(prisma: unknown): Express {
  return createApp({ prisma: prisma as PrismaClient, config });
}

/** The role and customer are re-read from the database, so these claims are not trusted. */
export function unitBearer(role: UserRole, customerId: string | null): string {
  const { token } = signAccessToken(
    { userId: UNIT_USER_ID, role, customerId },
    config.JWT_ACCESS_SECRET,
    '15m',
  );
  return `Bearer ${token}`;
}
