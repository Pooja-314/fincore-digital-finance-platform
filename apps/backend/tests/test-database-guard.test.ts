import { readdir, readFile } from 'node:fs/promises';
import { type PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { assertTestDatabase, requireTestDatabaseUrl } from './helpers/test-database.js';

const TEST_URL = 'postgresql://user:unit_test_value@127.0.0.1:55432/fincore_test?schema=public';

function clientConnectedTo(rows: unknown): Pick<PrismaClient, '$queryRaw'> {
  return { $queryRaw: vi.fn().mockResolvedValue(rows) };
}

describe('destructive test database guard', () => {
  it.each([TEST_URL, 'postgres://user:x@localhost/fincore_test'])(
    'accepts a loopback fincore_test URL',
    (url) => {
      expect(requireTestDatabaseUrl(url)).toBe(url);
    },
  );

  it.each([
    ['empty', ''],
    ['malformed', 'not a url'],
    ['development database', TEST_URL.replace('fincore_test', 'fincore_dev')],
    ['demo database', TEST_URL.replace('fincore_test', 'fincore_demo')],
    ['similar name', TEST_URL.replace('fincore_test', 'fincore_test2')],
    ['different case', TEST_URL.replace('fincore_test', 'FINCORE_TEST')],
    ['nested path', TEST_URL.replace('fincore_test', 'fincore_test/fincore_dev')],
    ['remote host', TEST_URL.replace('127.0.0.1', 'db.internal')],
    ['host override', `${TEST_URL}&host=/var/run/other`],
    ['database override', `${TEST_URL}&dbname=fincore_dev`],
    ['other protocol', TEST_URL.replace('postgresql:', 'mysql:')],
  ])('refuses %s without revealing the URL', (_label, url) => {
    let message = '';
    try {
      requireTestDatabaseUrl(url);
    } catch (error) {
      message = error instanceof Error ? error.message : '';
    }
    expect(message).toContain('Refusing to run destructive integration tests');
    expect(message).not.toContain('unit_test_value');
  });

  it('refuses when DATABASE_URL is not set', () => {
    vi.stubEnv('DATABASE_URL', undefined);
    try {
      expect(() => requireTestDatabaseUrl()).toThrow(/must explicitly target fincore_test/);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('accepts only a live connection to fincore_test', async () => {
    await expect(
      assertTestDatabase(clientConnectedTo([{ database_name: 'fincore_test' }])),
    ).resolves.toBeUndefined();
    for (const rows of [
      [{ database_name: 'fincore_dev' }],
      [{ database_name: 'fincore_demo' }],
      [],
    ]) {
      await expect(assertTestDatabase(clientConnectedTo(rows))).rejects.toThrow(/Refusing/);
    }
  });

  it('is applied by every test file that deletes data', async () => {
    const directory = new URL('./', import.meta.url);
    const destructive: string[] = [];
    for (const name of await readdir(directory)) {
      if (!name.endsWith('.integration.test.ts')) continue;
      const source = await readFile(new URL(name, directory), 'utf8');
      expect(source, name).not.toContain('fincore_dev');

      const truncateAt = source.indexOf('TRUNCATE TABLE');
      if (truncateAt === -1 && !source.includes('.deleteMany(')) continue;
      destructive.push(name);

      const urlCheckAt = source.indexOf('requireTestDatabaseUrl()');
      expect(urlCheckAt, name).toBeGreaterThan(-1);
      expect(urlCheckAt, name).toBeLessThan(source.indexOf('= createPrismaClient()'));
      const liveCheckAt = source.indexOf('await assertTestDatabase(prisma)');
      expect(liveCheckAt, name).toBeGreaterThan(-1);
      if (truncateAt !== -1) {
        expect(liveCheckAt, name).toBeLessThan(truncateAt);
      }
    }
    expect(destructive.sort()).toEqual([
      'api.integration.test.ts',
      'database.integration.test.ts',
      'notification-ops.integration.test.ts',
      'notifications.integration.test.ts',
      'payments.integration.test.ts',
      'reconciliation.integration.test.ts',
      'transfers.integration.test.ts',
    ]);
  });
});
