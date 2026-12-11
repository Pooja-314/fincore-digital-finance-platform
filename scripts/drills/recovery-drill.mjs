/* global AbortSignal, console, fetch, process, setTimeout */
/**
 * Recovery and duplicate-webhook drill.
 *
 *   node scripts/drills/recovery-drill.mjs
 *
 * Needs Docker and installed npm dependencies. It starts its own PostgreSQL container with
 * in-memory storage, a random name and a random password, and removes it at the end. It
 * ignores .env and DATABASE_URL, so it cannot reach any existing database.
 *
 * Results, including failures, are written to docs/incidents/evidence/.
 */
import { spawnSync } from 'node:child_process';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const BACKEND = join(ROOT, 'apps', 'backend');
const IMAGE = 'postgres:16-alpine';
const SUFFIX = randomBytes(4).toString('hex');
const CONTAINER = `fincore-drill-${SUFFIX}`;
const DATABASE = `fincore_drill_${SUFFIX}`;
const DB_USER = 'drill';
const DB_PASSWORD = randomBytes(24).toString('hex');
const WEBHOOK_SECRET = randomBytes(32).toString('hex');
const DUMP = '/tmp/drill.dump';
const STORM_SIZE = 50;

delete process.env.DATABASE_URL;

const checks = [];
const measurements = {};
let containerId = null;

function record(name, passed, detail) {
  checks.push({ name, passed, detail });
  console.log(`${passed ? 'PASS' : 'FAIL'}  ${name}${detail ? ` (${detail})` : ''}`);
}

function runCommand(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    ...options,
  });
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`.replaceAll(DB_PASSWORD, '***');
  return {
    ok: result.status === 0,
    stdout: (result.stdout ?? '').trim(),
    output,
    error: result.error,
  };
}

function mustRun(description, command, args, options) {
  const result = runCommand(command, args, options);
  if (!result.ok) {
    const reason = result.error ? result.error.message : result.output.trim().slice(-1500);
    throw new Error(`${description} failed: ${reason}`);
  }
  return result.stdout;
}

function inContainer(description, args) {
  return mustRun(description, 'docker', ['exec', containerId, ...args]);
}

function psqlArgs(sql, database) {
  return ['psql', '-X', '-At', '-v', 'ON_ERROR_STOP=1', '-U', DB_USER, '-d', database, '-c', sql];
}

function sql(query, database = DATABASE) {
  return inContainer('SQL', psqlArgs(query, database));
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

async function startDatabase() {
  // "-e POSTGRES_PASSWORD" with no value keeps the password out of the process list.
  containerId = mustRun(
    'Starting the disposable database',
    'docker',
    [
      ...['run', '-d', '--rm', '--name', CONTAINER, '--label', 'fincore.drill=true'],
      ...['-e', `POSTGRES_USER=${DB_USER}`, '-e', 'POSTGRES_PASSWORD'],
      ...['-e', `POSTGRES_DB=${DATABASE}`, '-p', '127.0.0.1::5432'],
      ...['--tmpfs', '/var/lib/postgresql/data:rw,size=512m', IMAGE],
    ],
    { env: { ...process.env, POSTGRES_PASSWORD: DB_PASSWORD } },
  )
    .split('\n')
    .pop();

  // Checking over TCP skips the temporary socket-only server used during initialisation.
  for (let attempt = 0; ; attempt += 1) {
    const ready = runCommand('docker', [
      ...['exec', containerId, 'pg_isready', '-h', '127.0.0.1'],
      ...['-U', DB_USER, '-d', DATABASE],
    ]);
    if (ready.ok) break;
    if (attempt >= 60) throw new Error('The disposable database did not become ready');
    await sleep(1000);
  }

  const published = mustRun('Reading the port', 'docker', ['port', containerId, '5432/tcp']);
  const port = /^127\.0\.0\.1:(\d+)$/m.exec(published)?.[1];
  if (!port) throw new Error(`Unexpected published port: ${published}`);
  return `postgresql://${DB_USER}:${DB_PASSWORD}@127.0.0.1:${port}/${DATABASE}?schema=public&connection_limit=10&pool_timeout=20`;
}

function prepareApplication(databaseUrl) {
  mustRun('Building the backend', process.execPath, [
    join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc'),
    '-p',
    join(BACKEND, 'tsconfig.build.json'),
  ]);
  mustRun(
    'Applying migrations',
    process.execPath,
    [
      join(ROOT, 'node_modules', 'prisma', 'build', 'index.js'),
      ...['migrate', 'deploy', '--schema', join(BACKEND, 'prisma', 'schema.prisma')],
    ],
    // An empty working directory, so that Prisma cannot pick up the repository's .env.
    {
      cwd: mkdtempSync(join(tmpdir(), 'fincore-drill-')),
      env: { ...process.env, DATABASE_URL: databaseUrl },
    },
  );
  const applied = Number(
    sql('SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NOT NULL'),
  );
  record('All migrations apply to an empty database', applied >= 12, `${applied} migrations`);
}

/** Row count and content hash of every table that matters, plus schema protections. */
function fingerprint() {
  const tables = [
    ...['customers', 'auth_users', 'refresh_sessions', 'currencies', 'financial_accounts'],
    ...['ledger_journals', 'ledger_entries', 'idempotency_keys', 'transfers', 'payments'],
    ...['webhook_events', 'notification_outbox', 'audit_events', '_prisma_migrations'],
  ];
  const rows = tables.map(
    (table) =>
      `SELECT '${table}', count(*)::text, coalesce(md5(string_agg(t::text, ',' ORDER BY t::text)), '-') FROM ${table} t`,
  );
  rows.push(
    `SELECT 'triggers', count(*)::text, coalesce(md5(string_agg(tgname, ',' ORDER BY tgname)), '-') FROM pg_trigger WHERE NOT tgisinternal`,
    `SELECT 'constraints', count(*)::text, coalesce(md5(string_agg(conname, ',' ORDER BY conname)), '-') FROM pg_constraint WHERE connamespace = 'public'::regnamespace`,
  );
  return sql(`${rows.join(' UNION ALL ')} ORDER BY 1`);
}

async function main() {
  const startedAt = new Date();
  const databaseUrl = await startDatabase();
  prepareApplication(databaseUrl);
  process.env.DATABASE_URL = databaseUrl;

  const load = (path) => import(pathToFileURL(join(BACKEND, 'dist', path)).href);
  const { createApp } = await load('app.js');
  const { loadConfig } = await load('config/env.js');
  const { createPrismaClient } = await load('db/client.js');
  const { runPaymentReconciliation } = await load('services/reconciliation.service.js');

  process.env.NODE_ENV = 'test'; // Quiet logs.
  const prisma = createPrismaClient();
  const [identity] = await prisma.$queryRaw`SELECT current_database()::text AS name`;
  if (identity.name !== DATABASE) throw new Error('Connected to an unexpected database; stopped');

  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: databaseUrl,
    JWT_ACCESS_SECRET: randomBytes(32).toString('hex'),
    JWT_REFRESH_SECRET: randomBytes(32).toString('hex'),
    PAYMENT_WEBHOOK_SECRET: WEBHOOK_SECRET,
  });
  const server = createApp({ prisma, config }).listen(0, '127.0.0.1');
  await new Promise((done) => server.once('listening', done));
  const origin = `http://127.0.0.1:${server.address().port}`;

  const call = async (method, path, { token, key, body, raw, headers } = {}) => {
    const response = await fetch(`${origin}${path}`, {
      method,
      signal: AbortSignal.timeout(60_000),
      headers: {
        ...(body !== undefined || raw !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(key ? { 'Idempotency-Key': key } : {}),
        ...headers,
      },
      body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
    });
    return {
      status: response.status,
      replayed: response.headers.get('x-idempotency-replayed') === 'true',
      body: await response.json().catch(() => null),
    };
  };

  const sendWebhook = (event, { secret = WEBHOOK_SECRET, ageSeconds = 0 } = {}) => {
    const raw = JSON.stringify(event);
    const timestamp = String(Math.floor(Date.now() / 1000) - ageSeconds);
    const signature = createHmac('sha256', secret).update(`${timestamp}.${raw}`).digest('hex');
    return call('POST', '/api/v1/webhooks/sandbox_mock', {
      raw,
      headers: { 'X-Webhook-Timestamp': timestamp, 'X-Webhook-Signature': signature },
    });
  };

  try {
    // ---------------------------------------------------------------- synthetic customers
    await prisma.currency.create({ data: { code: 'USD', name: 'US Dollar', minorUnits: 2 } });
    await prisma.financialAccount.create({
      data: {
        accountNumber: 'DRILL-CLEARING-USD',
        accountType: 'SYSTEM_CLEARING',
        normalBalance: 'DEBIT',
        currencyCode: 'USD',
        allowNegativeBalance: true,
      },
    });
    const createCustomer = async (name) => {
      const registered = await call('POST', '/api/v1/auth/register', {
        body: {
          email: `drill.${name}@fincore.example`,
          password: `Aa1!${randomBytes(16).toString('hex')}`,
          fullName: `Synthetic Drill ${name.toUpperCase()}`,
        },
      });
      if (registered.status !== 201) throw new Error(`Registration returned ${registered.status}`);
      const { user, tokens } = registered.body.data;
      const wallet = await prisma.financialAccount.create({
        data: {
          accountNumber: `DRILL-WALLET-${name.toUpperCase()}`,
          customerId: user.customerId,
          accountType: 'CUSTOMER_WALLET',
          normalBalance: 'CREDIT',
          currencyCode: 'USD',
        },
      });
      return { token: tokens.accessToken, walletId: wallet.id };
    };
    const a = await createCustomer('a');
    const b = await createCustomer('b');

    const balanceOf = async (customer) => {
      const response = await call('GET', `/api/v1/accounts/${customer.walletId}`, customer);
      return response.body?.data?.balances?.ledgerBalanceMinor ?? `HTTP ${response.status}`;
    };
    const checkBalances = async (name, expectedA, expectedB) => {
      const actual = `${await balanceOf(a)}/${await balanceOf(b)}`;
      record(name, actual === `${expectedA}/${expectedB}`, `A/B in cents: ${actual}`);
    };
    const transfer = (key, amountMinor) =>
      call('POST', '/api/v1/transfers', {
        token: a.token,
        key,
        body: {
          sourceAccountId: a.walletId,
          destinationAccountId: b.walletId,
          amountMinor,
          currencyCode: 'USD',
          description: 'Synthetic drill transfer',
        },
      });
    const reconcile = async () => {
      const report = await runPaymentReconciliation(prisma);
      const types = [...new Set(report.discrepancies.map((item) => item.type))].sort();
      return { critical: report.criticalCount, warnings: report.warningCount, types };
    };
    const describeReport = (report) =>
      `critical ${report.critical}, warnings ${report.warnings}${report.types.length ? `: ${report.types.join(', ')}` : ''}`;

    // ---------------------------------------------------------------- 1. duplicate webhooks
    console.log('\n-- Incident 1: duplicate webhook storm');
    const deposit = await call('POST', '/api/v1/payments', {
      token: a.token,
      key: randomUUID(),
      body: { accountId: a.walletId, amountMinor: '10000', currencyCode: 'USD' },
    });
    if (deposit.status !== 201) throw new Error(`Deposit returned ${deposit.status}`);
    const payment = deposit.body.data.payment;
    const success = (eventId) => ({
      eventId,
      eventType: 'payment.succeeded',
      providerReference: payment.providerReference,
      amountMinor: '10000',
      currencyCode: 'USD',
    });
    const settlementJournals = () =>
      prisma.ledgerJournal.count({ where: { referenceId: `JRN-${payment.referenceId}` } });

    const stormStart = Date.now();
    const storm = await Promise.all(
      Array.from({ length: STORM_SIZE }, () => sendWebhook(success('evt-drill-storm'))),
    );
    const stormStatuses = {};
    for (const { status } of storm) stormStatuses[status] = (stormStatuses[status] ?? 0) + 1;
    measurements.stormDeliveries = STORM_SIZE;
    measurements.stormFirstAttemptStatuses = stormStatuses;
    measurements.stormMilliseconds = Date.now() - stormStart;

    // A real provider redelivers on 5xx, so do the same.
    let outstanding = storm.filter(({ status }) => status >= 500).length;
    let redeliveries = 0;
    while (outstanding > 0 && redeliveries < STORM_SIZE * 3) {
      redeliveries += 1;
      if ((await sendWebhook(success('evt-drill-storm'))).status === 200) outstanding -= 1;
    }
    measurements.stormRedeliveries = redeliveries;
    record(
      `${STORM_SIZE} simultaneous duplicates are all accepted or safely retryable`,
      Object.keys(stormStatuses).every((status) => status === '200' || status === '503') &&
        outstanding === 0,
      `first attempt ${JSON.stringify(stormStatuses)}, ${redeliveries} redeliveries`,
    );
    record('The storm creates exactly one ledger journal', (await settlementJournals()) === 1);
    await checkBalances('The customer is credited exactly once', '10000', '0');

    const renamed = [];
    for (let n = 0; n < 10; n += 1) renamed.push(await sendWebhook(success(`evt-drill-new-${n}`)));
    record(
      'Ten more events with new IDs for the same payment change nothing',
      renamed.every(({ status }) => status === 200) && (await settlementJournals()) === 1,
    );
    const altered = await sendWebhook({ ...success('evt-drill-storm'), amountMinor: '99999' });
    record('A reused event ID with altered content is refused', altered.status === 409);
    const forged = await sendWebhook(success('evt-drill-forged'), { secret: 'x'.repeat(40) });
    record('A forged signature is refused', forged.status === 401);
    const stale = await sendWebhook(success('evt-drill-stale'), { ageSeconds: 3600 });
    record('An hour-old webhook is refused', stale.status === 400);

    const keptKey = randomUUID();
    const kept = await transfer(keptKey, '2500');
    const replay = await transfer(keptKey, '2500');
    record(
      'A repeated transfer request is replayed, not repeated',
      kept.status === 201 && !kept.replayed && replay.status === 201 && replay.replayed,
    );
    await checkBalances('Balances are correct before the backup', '7500', '2500');
    const before = await reconcile();
    record('Reconciliation finds nothing critical', before.critical === 0, describeReport(before));

    // ---------------------------------------------------------------- 2. backup
    console.log('\n-- Incident 2: total database loss');
    const atBackup = fingerprint();
    const backupStart = Date.now();
    inContainer('Backup', [
      ...['pg_dump', '-U', DB_USER, '--format=custom', '--no-owner', '--no-acl'],
      ...['--file', DUMP, DATABASE],
    ]);
    measurements.backupMilliseconds = Date.now() - backupStart;
    measurements.backupBytes = Number(inContainer('Backup size', ['stat', '-c', '%s', DUMP]));
    measurements.backupSha256 = inContainer('Backup hash', ['sha256sum', DUMP]).split(' ')[0];
    record(
      'A backup is created',
      measurements.backupBytes > 0,
      `${measurements.backupBytes} bytes`,
    );

    // Activity after the backup, which the restore must be expected to lose.
    const lostKey = randomUUID();
    const lost = await transfer(lostKey, '1000');
    const tampered = await sendWebhook({ ...success('evt-drill-tampered'), amountMinor: '77' });
    const detected = await reconcile();
    record(
      'Reconciliation detects a signed event with the wrong amount',
      tampered.status === 422 && detected.types.includes('AMOUNT_MISMATCH'),
      describeReport(detected),
    );
    if (lost.status !== 201) throw new Error(`Post-backup transfer returned ${lost.status}`);

    // ---------------------------------------------------------------- 3. loss and detection
    const lossAt = Date.now();
    sql(`DROP DATABASE "${DATABASE}" WITH (FORCE)`, 'postgres');
    const readiness = await call('GET', '/ready');
    record(
      'The readiness check reports the loss',
      readiness.status === 503,
      `HTTP ${readiness.status}`,
    );
    const liveness = await call('GET', '/health');
    record('The API process itself stays up', liveness.status === 200, `HTTP ${liveness.status}`);
    const during = await sendWebhook(success('evt-drill-during-outage'));
    record(
      'A webhook during the outage is told to retry',
      during.status === 503,
      `HTTP ${during.status}`,
    );

    // ---------------------------------------------------------------- 4. restore
    sql(`CREATE DATABASE "${DATABASE}"`, 'postgres');
    inContainer('Restore', [
      ...['pg_restore', '-U', DB_USER, '--no-owner', '--no-acl', '--exit-on-error'],
      ...['-d', DATABASE, DUMP],
    ]);
    const restored = fingerprint();
    let recovered = false;
    for (let attempt = 0; attempt < 60 && !recovered; attempt += 1) {
      recovered = (await call('GET', '/ready')).status === 200;
      if (!recovered) await sleep(500);
    }
    measurements.lossToReadyMilliseconds = Date.now() - lossAt;
    record(
      'The API recovers without a restart',
      recovered,
      `${measurements.lossToReadyMilliseconds} ms from loss to ready`,
    );
    record('Every table matches the backup exactly', restored === atBackup);
    if (restored !== atBackup) measurements.fingerprints = { atBackup, restored };

    const mutation = runCommand('docker', [
      ...['exec', containerId],
      ...psqlArgs('UPDATE ledger_entries SET amount_minor = amount_minor + 1', DATABASE),
    ]);
    record(
      'Restored ledger entries are still immutable',
      !mutation.ok && /immutable/i.test(mutation.output),
    );
    const unbalanced = sql(
      `SELECT count(*) FROM (SELECT 1 FROM ledger_entries GROUP BY journal_id, currency_code HAVING sum(CASE direction WHEN 'DEBIT' THEN amount_minor ELSE -amount_minor END) <> 0) x`,
    );
    record('No restored journal is unbalanced', unbalanced === '0', `${unbalanced} unbalanced`);
    await checkBalances('Balances return to their backup values', '7500', '2500');

    // ---------------------------------------------------------------- 5. what was lost
    const survivors = await prisma.transfer.count();
    measurements.transfersLostSinceBackup = 2 - survivors;
    record(
      'Exactly the one transfer made after the backup is lost, as expected',
      survivors === 1,
      'a logical backup cannot recover later transactions',
    );
    const resent = await transfer(lostKey, '1000');
    record(
      'Resending the lost transfer with its original key succeeds once',
      resent.status === 201 && !resent.replayed && (await transfer(lostKey, '1000')).replayed,
    );
    const redelivered = await sendWebhook(success('evt-drill-storm'));
    record(
      'Redelivering an old webhook after the restore does not credit again',
      redelivered.status === 200 && (await settlementJournals()) === 1,
    );
    await checkBalances('Final balances are correct', '6500', '3500');
    const after = await reconcile();
    record('Reconciliation finds nothing critical', after.critical === 0, describeReport(after));
  } finally {
    server.close();
    server.closeAllConnections();
    await prisma.$disconnect();
  }
  return startedAt;
}

function removeContainer() {
  if (containerId === null) return true;
  const removed = runCommand('docker', ['rm', '-f', containerId]).ok;
  containerId = null;
  return removed;
}

process.once('SIGINT', () => {
  removeContainer();
  process.exit(130);
});

const started = new Date();
let fatal = null;
try {
  await main();
} catch (error) {
  fatal = (error instanceof Error ? error.message : String(error)).replaceAll(DB_PASSWORD, '***');
  console.error(`\nFATAL ${fatal}`);
}
if (!removeContainer())
  console.error(`Could not remove container ${CONTAINER}; remove it by hand.`);

const failed = checks.filter(({ passed }) => !passed).length;
const passedOverall = fatal === null && failed === 0;
const git = runCommand('git', ['--no-optional-locks', '-C', ROOT, 'rev-parse', 'HEAD']);
const dirty = runCommand('git', ['--no-optional-locks', '-C', ROOT, 'status', '--porcelain']);
const evidence = {
  drill: 'recovery-and-duplicate-webhooks',
  result: passedOverall ? 'PASSED' : 'FAILED',
  startedAt: started.toISOString(),
  finishedAt: new Date().toISOString(),
  environment: {
    platform: process.platform,
    node: process.version,
    postgresImage: IMAGE,
    commit: git.ok ? git.stdout : 'unknown',
    uncommittedChanges: dirty.ok ? dirty.stdout !== '' : 'unknown',
    database: 'disposable container, in-memory storage, synthetic data only',
  },
  checksPassed: checks.length - failed,
  checksFailed: failed,
  fatalError: fatal,
  measurements,
  checks,
};
const directory = join(ROOT, 'docs', 'incidents', 'evidence');
mkdirSync(directory, { recursive: true });
const stamp = started.toISOString().replace(/[-:]|\.\d+/g, '');
const file = join(directory, `recovery-drill-${stamp}.json`);
writeFileSync(file, `${JSON.stringify(evidence, null, 2)}\n`);
console.log(
  `\n${evidence.result}: ${evidence.checksPassed} passed, ${failed} failed${fatal ? ', stopped early' : ''}`,
);
console.log(`Evidence: ${file}`);
process.exitCode = passedOverall ? 0 : 1;
