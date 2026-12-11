import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { type PrismaClient } from '@prisma/client';
import { createPrismaClient } from '../db/client.js';
import { hashPassword } from '../lib/crypto.js';

/**
 * Adds one synthetic RISK_ANALYST login to the isolated demo database. Operator-run only.
 *
 * The password is read from piped standard input and never printed. An account that already
 * exists is never changed. See docs/postman/README.md.
 */
const DATABASE_NAME = 'fincore_demo';
const DATABASE_MARKER =
  'FinCore synthetic demonstration database; isolated fincore-local Compose project';
const DATA_DIRECTORY = '/var/lib/postgresql/data';
const MAX_INPUT_CHARACTERS = 1024;

export const DEMO_STAFF_EMAIL = 'demo.risk.analyst@fincore.example';

/** An error whose message is written here, so it is safe to print. */
export class DemoStaffError extends Error {}

/** Checked before connecting. The URL contains a password, so it is never included in an error. */
export function assertDemoUrl(rawUrl: string | undefined): void {
  let url: URL;
  try {
    url = new URL(rawUrl ?? '');
  } catch {
    throw new DemoStaffError('DATABASE_URL is missing or invalid; nothing was changed.');
  }
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    url.pathname !== `/${DATABASE_NAME}`
  ) {
    throw new DemoStaffError(`DATABASE_URL must target ${DATABASE_NAME}; nothing was changed.`);
  }
}

export function parsePassword(input: string): string {
  const password = input.replace(/^\uFEFF/, '').replace(/\r?\n$/, '');
  if (
    !/^[\x21-\x7E]{20,128}$/.test(password) ||
    !/[A-Z]/.test(password) ||
    !/[a-z]/.test(password) ||
    !/[0-9]/.test(password) ||
    !/[^A-Za-z0-9]/.test(password)
  ) {
    throw new DemoStaffError(
      'Pipe in one password of 20 to 128 printable characters without spaces, with upper and lower case letters, a digit and a symbol; nothing was changed.',
    );
  }
  return password;
}

export async function provisionDemoStaff(prisma: PrismaClient, password: string): Promise<void> {
  const passwordHash = await hashPassword(password);

  // One transaction: the database is verified on the connection that writes, and the
  // account and its audit record are saved together or not at all.
  await prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<
      { database_name: string; data_directory: string; marker: string | null }[]
    >`
      SELECT
        current_database()::text AS database_name,
        current_setting('data_directory') AS data_directory,
        shobj_description(
          (SELECT oid FROM pg_database WHERE datname = current_database()),
          'pg_database'
        ) AS marker
    `;
    const identity = rows[0];
    if (
      identity?.database_name !== DATABASE_NAME ||
      identity.data_directory !== DATA_DIRECTORY ||
      identity.marker !== DATABASE_MARKER
    ) {
      throw new DemoStaffError('This is not the synthetic demo database; nothing was changed.');
    }

    const existing = await tx.authUser.findUnique({
      where: { email: DEMO_STAFF_EMAIL },
      select: { id: true },
    });
    if (existing) {
      throw new DemoStaffError('The demo staff login already exists; nothing was changed.');
    }

    const user = await tx.authUser.create({
      data: { email: DEMO_STAFF_EMAIL, passwordHash, role: 'RISK_ANALYST', isActive: true },
      select: { id: true },
    });
    await tx.auditEvent.create({
      data: {
        actorId: null,
        actorType: 'SYSTEM',
        action: 'DEMO_STAFF_PROVISIONED',
        resourceType: 'AUTH_USER',
        resourceId: user.id,
        correlationId: `demo-staff-${randomUUID()}`,
        metadata: { role: 'RISK_ANALYST', syntheticDemo: true },
      },
    });
  });
}

/** Other errors, such as Prisma's, can quote the password hash, so only their name is shown. */
export function describeFailure(error: unknown): string {
  if (error instanceof DemoStaffError) return error.message;
  return `Could not create the demo staff login (${error instanceof Error ? error.name : 'unknown error'}).`;
}

async function readPipedInput(): Promise<string> {
  // Typing at a terminal would show the password on screen.
  if (process.stdin.isTTY) {
    throw new DemoStaffError('Pipe the password in instead of typing it; nothing was changed.');
  }
  process.stdin.setEncoding('utf8');
  let input = '';
  for await (const chunk of process.stdin) {
    input += String(chunk);
    if (input.length > MAX_INPUT_CHARACTERS) break;
  }
  return input;
}

async function main(): Promise<void> {
  assertDemoUrl(process.env.DATABASE_URL);
  const password = parsePassword(await readPipedInput());
  const prisma = createPrismaClient();
  try {
    await provisionDemoStaff(prisma, password);
  } finally {
    await prisma.$disconnect();
  }
  console.log(`Created synthetic RISK_ANALYST login ${DEMO_STAFF_EMAIL}. Password not shown.`);
}

const entryPath = process.argv[1];
if (entryPath !== undefined && import.meta.url === pathToFileURL(resolve(entryPath)).href) {
  main().catch((error: unknown) => {
    console.error(describeFailure(error));
    process.exitCode = 1;
  });
}
