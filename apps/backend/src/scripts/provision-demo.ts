import { randomInt } from 'node:crypto';
import { open, readFile, stat } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { type Prisma } from '@prisma/client';
import { createPrismaClient } from '../db/client.js';
import { getAccountBalances, postLedgerJournal } from '../db/ledger.js';
import { verifyPassword } from '../lib/crypto.js';
import { registerCustomer } from '../services/auth.service.js';
import { loadConfig } from '../config/env.js';

const DATABASE_NAME = 'fincore_demo';
const DATABASE_MARKER =
  'FinCore synthetic demonstration database; isolated fincore-local Compose project';
const DATASET_VERSION = 'fincore-demo-v1';
const DEMO_CUSTOMERS = [
  {
    email: 'demo.customer.a@fincore.example',
    fullName: 'Synthetic Demo Customer A',
    accountNumber: 'DEMO-WALLET-A-USD',
    openingBalanceMinor: 25_000n,
    journalReference: 'DEMO-OPENING-A-V1',
    description: 'Synthetic demo opening balance — Customer A',
  },
  {
    email: 'demo.customer.b@fincore.example',
    fullName: 'Synthetic Demo Customer B',
    accountNumber: 'DEMO-WALLET-B-USD',
    openingBalanceMinor: 4_000n,
    journalReference: 'DEMO-OPENING-B-V1',
    description: 'Synthetic demo opening balance — Customer B',
  },
] as const;
const TREASURY_ACCOUNT_NUMBER = 'DEMO-SYSTEM-TREASURY-USD';

interface DemoCredentialCustomer {
  email: string;
  fullName: string;
  password: string;
  accountNumber: string;
  accountId?: string;
}

interface DemoCredentials {
  synthetic: true;
  version: 1;
  customers: [DemoCredentialCustomer, DemoCredentialCustomer];
}

function assertTargetUrl(): void {
  const rawUrl = process.env.DATABASE_URL;
  if (!rawUrl) throw new Error('DATABASE_URL is required; no database connection attempted.');

  let databaseUrl: URL;
  try {
    databaseUrl = new URL(rawUrl);
  } catch {
    throw new Error('DATABASE_URL is invalid; no database connection attempted.');
  }

  const databaseName = decodeURIComponent(databaseUrl.pathname.replace(/^\//, ''));
  if (databaseUrl.protocol !== 'postgresql:' && databaseUrl.protocol !== 'postgres:') {
    throw new Error('Demo provisioning only supports the verified local PostgreSQL target.');
  }
  if (
    databaseName !== DATABASE_NAME ||
    !['localhost', '127.0.0.1'].includes(databaseUrl.hostname) ||
    databaseUrl.port !== '55432'
  ) {
    throw new Error(
      'Refusing to connect: DATABASE_URL must target fincore_demo at localhost:55432.',
    );
  }
}

async function assertDemoDatabase(
  db: Pick<Prisma.TransactionClient, '$queryRaw'> | ReturnType<typeof createPrismaClient>,
): Promise<void> {
  const rows = await db.$queryRaw<
    { database_name: string; data_directory: string; marker: string | null }[]
  >`
    SELECT
      current_database() AS database_name,
      current_setting('data_directory') AS data_directory,
      shobj_description(
        (SELECT oid FROM pg_database WHERE datname = current_database()),
        'pg_database'
      ) AS marker
  `;
  const identity = rows[0];
  if (
    identity?.database_name !== DATABASE_NAME ||
    identity.data_directory !== '/var/lib/postgresql/data' ||
    identity.marker !== DATABASE_MARKER
  ) {
    throw new Error('Database identity guard failed; no provisioning writes were performed.');
  }
}

function randomPassword(): string {
  const uppercase = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lowercase = 'abcdefghijkmnopqrstuvwxyz';
  const digits = '23456789';
  const symbols = '!#$%&*+-=?@_';
  const alphabet = `${uppercase}${lowercase}${digits}${symbols}`;
  const choose = (characters: string): string => characters[randomInt(characters.length)] ?? '';
  const characters = [
    choose(uppercase),
    choose(lowercase),
    choose(digits),
    choose(symbols),
    ...Array.from({ length: 32 }, () => choose(alphabet)),
  ];
  for (let index = characters.length - 1; index > 0; index -= 1) {
    const swapIndex = randomInt(index + 1);
    [characters[index], characters[swapIndex]] = [
      characters[swapIndex] ?? '',
      characters[index] ?? '',
    ];
  }
  return characters.join('');
}

function credentialsPath(): string {
  const configuredPath = process.env.FINCORE_DEMO_CREDENTIALS_FILE;
  if (!configuredPath || !isAbsolute(configuredPath)) {
    throw new Error(
      'Set FINCORE_DEMO_CREDENTIALS_FILE to an absolute path outside the repository.',
    );
  }
  const target = resolve(configuredPath);
  const repositoryRoot = resolve(process.cwd(), '../..');
  const relativePath = relative(repositoryRoot, target);
  if (
    relativePath === '' ||
    (relativePath !== '..' && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath))
  ) {
    throw new Error('Demo credentials must be stored outside the repository.');
  }
  return target;
}

function validateCredentials(value: unknown): DemoCredentials {
  if (typeof value !== 'object' || value === null) {
    throw new Error('The external demo credential file has an invalid format.');
  }
  const credentials = value as { synthetic?: unknown; version?: unknown; customers?: unknown };
  if (
    credentials.synthetic !== true ||
    credentials.version !== 1 ||
    !Array.isArray(credentials.customers) ||
    credentials.customers.length !== 2
  ) {
    throw new Error('The external demo credential file has an invalid format.');
  }
  const customers = credentials.customers as (Partial<DemoCredentialCustomer> | null | undefined)[];
  for (const [index, definition] of DEMO_CUSTOMERS.entries()) {
    const candidate = customers[index];
    if (
      candidate?.email !== definition.email ||
      candidate.fullName !== definition.fullName ||
      candidate.accountNumber !== definition.accountNumber ||
      typeof candidate.password !== 'string' ||
      candidate.password.length < 32
    ) {
      throw new Error('The external demo credential file does not match this synthetic dataset.');
    }
  }
  return value as DemoCredentials;
}

async function readCredentials(path: string): Promise<DemoCredentials | null> {
  try {
    const details = await stat(path);
    if (!details.isFile()) throw new Error('The external demo credential path is not a file.');
    return validateCredentials(JSON.parse(await readFile(path, 'utf8')) as unknown);
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
      return null;
    }
    throw error;
  }
}

async function writeCredentials(path: string, credentials: DemoCredentials): Promise<void> {
  await import('node:fs/promises').then(({ mkdir }) => mkdir(dirname(path), { recursive: true }));
  const handle = await open(path, 'wx', 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(credentials, null, 2)}\n`, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function getOrCreateCredentials(
  prisma: ReturnType<typeof createPrismaClient>,
  path: string,
): Promise<DemoCredentials> {
  const existing = await readCredentials(path);
  if (existing) return existing;

  const existingUsers = await prisma.authUser.count({
    where: { email: { in: DEMO_CUSTOMERS.map(({ email }) => email) } },
  });
  if (existingUsers > 0) {
    throw new Error(
      'Synthetic demo users already exist but their external credentials file is missing; refusing to reset passwords.',
    );
  }

  const credentials: DemoCredentials = {
    synthetic: true,
    version: 1,
    customers: DEMO_CUSTOMERS.map((customer) => ({
      email: customer.email,
      fullName: customer.fullName,
      password: randomPassword(),
      accountNumber: customer.accountNumber,
    })) as DemoCredentials['customers'],
  };
  await writeCredentials(path, credentials);
  return credentials;
}

async function ensureCurrency(prisma: ReturnType<typeof createPrismaClient>): Promise<void> {
  const currency = await prisma.currency.findUnique({ where: { code: 'USD' } });
  if (currency) {
    if (currency.name !== 'US Dollar' || currency.minorUnits !== 2 || !currency.isActive) {
      throw new Error('Unexpected USD currency configuration; stopped without changing it.');
    }
    return;
  }
  await assertDemoDatabase(prisma);
  await prisma.currency.create({
    data: { code: 'USD', name: 'US Dollar', minorUnits: 2, isActive: true },
  });
  await assertDemoDatabase(prisma);
}

async function ensureCustomer(
  prisma: ReturnType<typeof createPrismaClient>,
  config: ReturnType<typeof loadConfig>,
  credentials: DemoCredentialCustomer,
): Promise<{ id: string; customerId: string }> {
  const existing = await prisma.authUser.findUnique({
    where: { email: credentials.email },
    include: { customer: true },
  });
  if (existing) {
    if (
      existing.role !== 'CUSTOMER' ||
      !existing.isActive ||
      !existing.customerId ||
      existing.customer?.email !== credentials.email ||
      existing.customer.fullName !== credentials.fullName ||
      existing.customer.status !== 'ACTIVE' ||
      !(await verifyPassword(credentials.password, existing.passwordHash))
    ) {
      throw new Error(
        `Existing synthetic user ${credentials.email} does not match the credential file.`,
      );
    }
    return { id: existing.id, customerId: existing.customerId };
  }

  await assertDemoDatabase(prisma);
  const registered = await registerCustomer(prisma, config, {
    email: credentials.email,
    password: credentials.password,
    fullName: credentials.fullName,
    correlationId: `demo-provision-${credentials.email}`,
    userAgent: 'FinCore synthetic demo provisioner',
    ipAddress: '127.0.0.1',
  });
  await assertDemoDatabase(prisma);
  if (registered.user.role !== 'CUSTOMER' || !registered.user.customerId) {
    throw new Error('Customer registration returned an unexpected role or customer link.');
  }
  return { id: registered.user.id, customerId: registered.user.customerId };
}

async function ensureAccount(
  prisma: ReturnType<typeof createPrismaClient>,
  input: {
    accountNumber: string;
    customerId: string | null;
    accountType: 'CUSTOMER_WALLET' | 'SYSTEM_TREASURY';
    normalBalance: 'CREDIT' | 'DEBIT';
    allowNegativeBalance: boolean;
  },
): Promise<{ id: string }> {
  const existing = await prisma.financialAccount.findUnique({
    where: { accountNumber: input.accountNumber },
  });
  if (existing) {
    if (
      existing.customerId !== input.customerId ||
      existing.accountType !== input.accountType ||
      existing.normalBalance !== input.normalBalance ||
      existing.currencyCode !== 'USD' ||
      existing.status !== 'ACTIVE' ||
      existing.allowNegativeBalance !== input.allowNegativeBalance
    ) {
      throw new Error(
        `Existing synthetic account ${input.accountNumber} has unexpected attributes.`,
      );
    }
    return { id: existing.id };
  }

  await assertDemoDatabase(prisma);
  const account = await prisma.financialAccount.create({
    data: {
      accountNumber: input.accountNumber,
      customerId: input.customerId,
      accountType: input.accountType,
      normalBalance: input.normalBalance,
      currencyCode: 'USD',
      status: 'ACTIVE',
      allowNegativeBalance: input.allowNegativeBalance,
    },
    select: { id: true },
  });
  await assertDemoDatabase(prisma);
  return account;
}

function expectedOpeningEntries(
  treasuryId: string,
  walletId: string,
  amount: bigint,
): {
  accountId: string;
  direction: 'DEBIT' | 'CREDIT';
  amountMinor: bigint;
  currencyCode: 'USD';
}[] {
  return [
    { accountId: treasuryId, direction: 'DEBIT', amountMinor: amount, currencyCode: 'USD' },
    { accountId: walletId, direction: 'CREDIT', amountMinor: amount, currencyCode: 'USD' },
  ];
}

async function ensureOpeningJournal(
  prisma: ReturnType<typeof createPrismaClient>,
  input: {
    referenceId: string;
    description: string;
    amount: bigint;
    treasuryId: string;
    walletId: string;
  },
): Promise<void> {
  const expectedEntries = expectedOpeningEntries(input.treasuryId, input.walletId, input.amount);
  const existing = await prisma.ledgerJournal.findUnique({
    where: { referenceId: input.referenceId },
    include: { entries: { orderBy: { lineNumber: 'asc' } } },
  });
  if (existing) {
    const metadata = existing.metadata as { syntheticDemo?: unknown; dataset?: unknown };
    const matches =
      existing.status === 'POSTED' &&
      existing.journalType === 'DEPOSIT' &&
      existing.description === input.description &&
      metadata.syntheticDemo === true &&
      metadata.dataset === DATASET_VERSION &&
      existing.entries.length === expectedEntries.length &&
      expectedEntries.every((expected, index) => {
        const actual = existing.entries[index];
        return (
          actual?.accountId === expected.accountId &&
          actual.direction === expected.direction &&
          actual.amountMinor === expected.amountMinor &&
          actual.currencyCode === expected.currencyCode
        );
      });
    if (!matches)
      throw new Error(`Existing journal ${input.referenceId} differs from the demo dataset.`);
    return;
  }

  await assertDemoDatabase(prisma);
  await postLedgerJournal(prisma, {
    referenceId: input.referenceId,
    journalType: 'DEPOSIT',
    description: input.description,
    correlationId: input.referenceId,
    metadata: { syntheticDemo: true, dataset: DATASET_VERSION },
    entries: expectedEntries,
  });
  await assertDemoDatabase(prisma);
}

async function main(): Promise<void> {
  assertTargetUrl();
  const prisma = createPrismaClient();
  const credentialFile = credentialsPath();
  try {
    await assertDemoDatabase(prisma);
    const credentials = await getOrCreateCredentials(prisma, credentialFile);
    const config = loadConfig(process.env);

    await ensureCurrency(prisma);
    const customerA = await ensureCustomer(prisma, config, credentials.customers[0]);
    const customerB = await ensureCustomer(prisma, config, credentials.customers[1]);

    const treasury = await ensureAccount(prisma, {
      accountNumber: TREASURY_ACCOUNT_NUMBER,
      customerId: null,
      accountType: 'SYSTEM_TREASURY',
      normalBalance: 'DEBIT',
      allowNegativeBalance: true,
    });
    const accountA = await ensureAccount(prisma, {
      accountNumber: DEMO_CUSTOMERS[0].accountNumber,
      customerId: customerA.customerId,
      accountType: 'CUSTOMER_WALLET',
      normalBalance: 'CREDIT',
      allowNegativeBalance: false,
    });
    const accountB = await ensureAccount(prisma, {
      accountNumber: DEMO_CUSTOMERS[1].accountNumber,
      customerId: customerB.customerId,
      accountType: 'CUSTOMER_WALLET',
      normalBalance: 'CREDIT',
      allowNegativeBalance: false,
    });

    await ensureOpeningJournal(prisma, {
      referenceId: DEMO_CUSTOMERS[0].journalReference,
      description: DEMO_CUSTOMERS[0].description,
      amount: DEMO_CUSTOMERS[0].openingBalanceMinor,
      treasuryId: treasury.id,
      walletId: accountA.id,
    });
    await ensureOpeningJournal(prisma, {
      referenceId: DEMO_CUSTOMERS[1].journalReference,
      description: DEMO_CUSTOMERS[1].description,
      amount: DEMO_CUSTOMERS[1].openingBalanceMinor,
      treasuryId: treasury.id,
      walletId: accountB.id,
    });

    const [balanceA, balanceB] = await Promise.all([
      getAccountBalances(prisma, accountA.id),
      getAccountBalances(prisma, accountB.id),
    ]);
    const initial =
      balanceA.ledgerBalanceMinor === 25_000n && balanceB.ledgerBalanceMinor === 4_000n;
    const transferred =
      balanceA.ledgerBalanceMinor === 23_750n && balanceB.ledgerBalanceMinor === 5_250n;
    if (!initial && !transferred) {
      throw new Error(
        'Demo wallets contain balances outside the known before/after transfer states.',
      );
    }

    const savedCredentials: DemoCredentials = {
      ...credentials,
      customers: [
        { ...credentials.customers[0], accountId: accountA.id },
        { ...credentials.customers[1], accountId: accountB.id },
      ],
    };
    const handle = await open(credentialFile, 'w', 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(savedCredentials, null, 2)}\n`, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }

    console.log('Synthetic FinCore demo dataset is provisioned.');
    console.log(`Credentials file: ${credentialFile}`);
    console.log(
      `Customer A: ${credentials.customers[0].email} · wallet ${accountA.id} · opening USD 250.00`,
    );
    console.log(
      `Customer B: ${credentials.customers[1].email} · wallet ${accountB.id} · opening USD 40.00`,
    );
    console.log(`System treasury: ${TREASURY_ACCOUNT_NUMBER} · ${treasury.id}`);
    console.log(
      `Current known state: ${initial ? 'opening balances' : 'demo transfer already posted'}.`,
    );
    console.log(
      'Password values are saved only to the restricted external credential file and are not displayed.',
    );
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Demo provisioning failed.');
  process.exitCode = 1;
});
