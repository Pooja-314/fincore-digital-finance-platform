import { PrismaClient } from '@prisma/client';

/**
 * Creates a PrismaClient bound to the configured PostgreSQL DATABASE_URL.
 * Callers are responsible for disconnecting cleanly on shutdown or test teardown.
 */
export function createPrismaClient(): PrismaClient {
  return new PrismaClient();
}
