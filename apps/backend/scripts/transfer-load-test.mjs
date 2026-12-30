/**
 * Races two transfers for one balance, then load-tests POST /api/v1/transfers over HTTP.
 *
 *   npm run build --workspace @fincore/backend
 *   node apps/backend/scripts/transfer-load-test.mjs [--transfers 2000] [--concurrency 16] [--rounds 50]
 *
 * DATABASE_URL must be the disposable loopback database `fincore_test`: every table is truncated.
 */
/* global process, console, fetch, setTimeout, performance, URL */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import { parseArgs } from 'node:util';
import { createApp } from '../dist/app.js';
import { loadConfig } from '../dist/config/env.js';
import { createPrismaClient } from '../dist/db/client.js';
import { getAccountBalances, postLedgerJournal } from '../dist/db/ledger.js';

const { values } = parseArgs({
  options: {
    transfers: { type: 'string', default: '2000' },
    concurrency: { type: 'string', default: '16' },
    rounds: { type: 'string', default: '50' },
  },
});
const transfers = Number(values.transfers);
const concurrency = Number(values.concurrency);
const rounds = Number(values.rounds);

const url = new URL(process.env.DATABASE_URL ?? 'missing:');
if (!['localhost', '127.0.0.1'].includes(url.hostname) || url.pathname !== '/fincore_test') {
  throw new Error('Refusing to run: DATABASE_URL must be the loopback database fincore_test.');
}

const prisma = createPrismaClient();
const [{ name }] = await prisma.$queryRaw`SELECT current_database()::text AS name`;
assert.equal(name, 'fincore_test');
await prisma.$executeRawUnsafe(
  'TRUNCATE transfers, refresh_sessions, auth_users, audit_events, settlement_records, account_holds, ledger_entries, ledger_journals, idempotency_keys, financial_accounts, customers, currencies RESTART IDENTITY CASCADE',
);

const secret = () => randomUUID() + randomUUID();
const config = loadConfig({
  NODE_ENV: 'test',
  LOG_LEVEL: 'error',
  BACKEND_PORT: '4099',
  DATABASE_URL: process.env.DATABASE_URL,
  JWT_ACCESS_SECRET: secret(),
  JWT_REFRESH_SECRET: secret(),
  JWT_ACCESS_TTL: '15m',
  JWT_REFRESH_TTL: '7d',
  CORS_ALLOWED_ORIGINS: 'http://localhost:3000',
  PAYMENT_WEBHOOK_SECRET: secret(),
});
const server = createApp({ prisma, config }).listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
const base = `http://127.0.0.1:${String(server.address().port)}/api/v1`;

async function post(path, body, headers = {}) {
  const res = await fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

let accountNumber = 0;
const account = (customerId, data = {}) =>
  prisma.financialAccount.create({
    data: {
      accountNumber: `LOAD-${String((accountNumber += 1))}`,
      customerId,
      accountType: 'CUSTOMER_WALLET',
      normalBalance: 'CREDIT',
      currencyCode: 'USD',
      ...data,
    },
  });
const fund = (treasuryId, accountId, amountMinor) =>
  postLedgerJournal(prisma, {
    referenceId: `FUND-${randomUUID()}`,
    journalType: 'DEPOSIT',
    description: 'Synthetic funding',
    correlationId: 'load-test',
    entries: [
      { accountId: treasuryId, direction: 'DEBIT', amountMinor, currencyCode: 'USD' },
      { accountId, direction: 'CREDIT', amountMinor, currencyCode: 'USD' },
    ],
  });
const balance = async (id) => (await getAccountBalances(prisma, id)).ledgerBalanceMinor;

await prisma.currency.create({ data: { code: 'USD', name: 'US Dollar', minorUnits: 2 } });
const registered = await post('/auth/register', {
  email: 'load@fincore.example',
  password: 'StrongPassword!123',
  fullName: 'Load Test',
});
assert.equal(registered.status, 201);
const { user, tokens } = registered.body.data;
const send = (sourceAccountId, destinationAccountId, amountMinor) =>
  post(
    '/transfers',
    {
      sourceAccountId,
      destinationAccountId,
      amountMinor,
      currencyCode: 'USD',
      description: 'Load',
    },
    { authorization: `Bearer ${tokens.accessToken}`, 'idempotency-key': `load-${randomUUID()}` },
  );
const treasury = await account(null, {
  accountType: 'SYSTEM_TREASURY',
  normalBalance: 'DEBIT',
  allowNegativeBalance: true,
});

// --- 1. Two transfers of 60.00 compete for a balance of 100.00 -----------------------------------
for (let round = 0; round < rounds; round += 1) {
  const [from, a, b] = await Promise.all([1, 2, 3].map(() => account(user.customerId)));
  await fund(treasury.id, from.id, 10_000n);
  const results = await Promise.all([send(from.id, a.id, '6000'), send(from.id, b.id, '6000')]);
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 422]);
  assert.equal(results.find((r) => r.status === 422).body.error.code, 'INSUFFICIENT_FUNDS');
  assert.equal(await balance(from.id), 4_000n);
  assert.equal((await balance(a.id)) + (await balance(b.id)), 6_000n);
  // One funding credit and exactly one transfer debit
  assert.equal(await prisma.ledgerEntry.count({ where: { accountId: from.id } }), 2);
}

// --- 2. Load ------------------------------------------------------------------------------------
async function load(label, pairs) {
  const latencies = [];
  const statuses = {};
  let sent = 0;
  let sampling = true;
  let maxLockWaiters = 0;
  const sampler = (async () => {
    while (sampling) {
      const [row] = await prisma.$queryRaw`
        SELECT count(*)::int AS waiting FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      maxLockWaiters = Math.max(maxLockWaiters, row.waiting);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  })();
  const [before] =
    await prisma.$queryRaw`SELECT deadlocks::int FROM pg_stat_database WHERE datname = current_database()`;
  const start = performance.now();
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (sent < transfers) {
        const [from, to] = pairs[sent % pairs.length];
        sent += 1;
        const t = performance.now();
        const { status } = await send(from, to, '1');
        latencies.push(performance.now() - t);
        statuses[status] = (statuses[status] ?? 0) + 1;
      }
    }),
  );
  const seconds = (performance.now() - start) / 1000;
  sampling = false;
  await sampler;
  const [after] =
    await prisma.$queryRaw`SELECT deadlocks::int FROM pg_stat_database WHERE datname = current_database()`;
  latencies.sort((x, y) => x - y);
  const pct = (p) => Number(latencies[Math.ceil((p / 100) * latencies.length) - 1].toFixed(1));
  return {
    scenario: label,
    transfers,
    concurrency,
    transfersPerSecond: Number((transfers / seconds).toFixed(1)),
    latencyMs: { p50: pct(50), p95: pct(95), p99: pct(99) },
    statuses,
    errorRate: 1 - (statuses[201] ?? 0) / transfers,
    maxSessionsWaitingOnLocks: maxLockWaiters,
    deadlocks: after.deadlocks - before.deadlocks,
  };
}

const wallets = await Promise.all(
  Array.from({ length: concurrency * 8 }, () => account(user.customerId)),
);
for (const wallet of wallets) await fund(treasury.id, wallet.id, 1_000_000n);
const spread = [];
for (let i = 0; i < wallets.length; i += 2) spread.push([wallets[i].id, wallets[i + 1].id]);

await load('warm-up', spread);
const results = [
  await load('independent accounts', spread),
  await load('every transfer debits the same account', [[wallets[0].id, wallets[1].id]]),
];

const [ledger] = await prisma.$queryRaw`
  SELECT (SELECT count(*)::int FROM transfers) AS transfers,
         (SELECT count(*)::int FROM (
            SELECT journal_id FROM ledger_entries GROUP BY journal_id
            HAVING sum(CASE direction WHEN 'DEBIT' THEN amount_minor ELSE -amount_minor END) <> 0) x) AS unbalanced`;
assert.equal(ledger.unbalanced, 0);
assert.equal(
  ledger.transfers,
  rounds + 3 * transfers - results.reduce((n, r) => n + transfers - (r.statuses[201] ?? 0), 0),
);
const [{ version }] = await prisma.$queryRaw`SHOW server_version`.then((r) => [
  { version: r[0].server_version },
]);

console.log(
  JSON.stringify(
    {
      race: { rounds, result: 'one of two transfers succeeded every time; no negative balance' },
      load: results,
      ledger: { unbalancedJournals: 0, transfersRecorded: ledger.transfers },
      environment: {
        cpu: os.cpus()[0]?.model,
        cores: os.cpus().length,
        memoryGB: Math.round(os.totalmem() / 1e9),
        node: process.version,
        postgres: version,
        note: 'client, API and database share this machine',
      },
    },
    null,
    2,
  ),
);
server.close();
await prisma.$disconnect();
