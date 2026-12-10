import { type PrismaClient } from '@prisma/client';

/** The only database that destructive integration tests may ever touch. */
export const REQUIRED_TEST_DATABASE = 'fincore_test';

const ALLOWED_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
/** Connection parameters that could redirect the client away from the URL that was checked. */
const REDIRECTING_PARAMETERS = new Set(['host', 'hostaddr', 'port', 'dbname', 'service']);

/**
 * Validates DATABASE_URL before any client is created. There is deliberately no
 * default: destructive tests must be pointed at the test database explicitly.
 * Errors never include the URL because it contains credentials.
 */
export function requireTestDatabaseUrl(
  rawUrl: string | undefined = process.env.DATABASE_URL,
): string {
  const refuse = (reason: string): never => {
    throw new Error(`Refusing to run destructive integration tests: ${reason}`);
  };

  if (rawUrl === undefined || rawUrl.trim() === '') {
    return refuse(`DATABASE_URL must explicitly target ${REQUIRED_TEST_DATABASE}.`);
  }
  if (!URL.canParse(rawUrl)) {
    return refuse('DATABASE_URL is not a valid URL.');
  }

  const url = new URL(rawUrl);
  if (url.protocol !== 'postgresql:' && url.protocol !== 'postgres:') {
    return refuse('DATABASE_URL must be a PostgreSQL URL.');
  }
  if (!ALLOWED_HOSTS.has(url.hostname)) {
    return refuse('DATABASE_URL must use a loopback host.');
  }
  // Exact comparison on the raw path: an encoded or differently cased name is refused.
  if (url.pathname !== `/${REQUIRED_TEST_DATABASE}`) {
    return refuse(`DATABASE_URL must target the ${REQUIRED_TEST_DATABASE} database.`);
  }
  for (const name of url.searchParams.keys()) {
    if (REDIRECTING_PARAMETERS.has(name.toLowerCase())) {
      return refuse('DATABASE_URL must not override the connection target.');
    }
  }
  return rawUrl;
}

/**
 * Confirms the identity of the live connection. Call immediately before every
 * destructive statement, so the check cannot be skipped by configuration alone.
 */
export async function assertTestDatabase(prisma: Pick<PrismaClient, '$queryRaw'>): Promise<void> {
  const rows = await prisma.$queryRaw<{ database_name: string }[]>`
    SELECT current_database()::text AS "database_name"
  `;
  if (rows.length !== 1 || rows[0]?.database_name !== REQUIRED_TEST_DATABASE) {
    throw new Error(
      `Refusing to run destructive integration tests: the connected database is not ${REQUIRED_TEST_DATABASE}.`,
    );
  }
}
