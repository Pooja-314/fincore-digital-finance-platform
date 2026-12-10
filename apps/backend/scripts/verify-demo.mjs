/* global URL, console, process */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import request from 'supertest';
import { createApp } from '../dist/app.js';
import { loadConfig } from '../dist/config/env.js';
import { createPrismaClient } from '../dist/db/client.js';
import { hashRequestPayload } from '../dist/lib/crypto.js';

const databaseMarker =
  'FinCore synthetic demonstration database; isolated fincore-local Compose project';
const credentialsPath = process.env.FINCORE_DEMO_CREDENTIALS_FILE;
const transferKey = 'fincore-demo-transfer-customer-a-to-b-v1';
const transferPayload = {
  sourceAccountId: '',
  destinationAccountId: '',
  amountMinor: '1250',
  currencyCode: 'USD',
  description: 'Synthetic demo transfer to Customer B',
};

function assertTargetUrl() {
  const raw = process.env.DATABASE_URL;
  assert.ok(raw, 'DATABASE_URL must be set to the demo database');
  const url = new URL(raw);
  assert.ok(['postgres:', 'postgresql:'].includes(url.protocol));
  assert.equal(decodeURIComponent(url.pathname.slice(1)), 'fincore_demo');
  assert.ok(['localhost', '127.0.0.1'].includes(url.hostname));
  assert.equal(url.port, '55432');
}

async function readCredentials() {
  assert.ok(credentialsPath && path.isAbsolute(credentialsPath));
  const document = JSON.parse(await readFile(credentialsPath, 'utf8'));
  assert.equal(document.synthetic, true);
  assert.equal(document.version, 1);
  assert.equal(document.customers?.length, 2);
  for (const customer of document.customers) {
    assert.equal(typeof customer.email, 'string');
    assert.equal(typeof customer.password, 'string');
    assert.equal(typeof customer.accountId, 'string');
  }
  return document.customers;
}

async function assertDatabaseIdentity(prisma) {
  const rows = await prisma.$queryRaw`
    SELECT
      current_database() AS database_name,
      current_setting('data_directory') AS data_directory,
      shobj_description(
        (SELECT oid FROM pg_database WHERE datname = current_database()),
        'pg_database'
      ) AS marker
  `;
  assert.equal(rows[0]?.database_name, 'fincore_demo');
  assert.equal(rows[0]?.data_directory, '/var/lib/postgresql/data');
  assert.equal(rows[0]?.marker, databaseMarker);
}

function expectStatus(response, status, operation) {
  assert.equal(
    response.status,
    status,
    `${operation} returned ${response.status}: ${JSON.stringify(response.body?.error ?? {})}`,
  );
}

async function authenticate(app, prisma, customer) {
  await assertDatabaseIdentity(prisma);
  const response = await request(app)
    .post('/api/v1/auth/login')
    .send({ email: customer.email, password: customer.password });
  expectStatus(response, 200, `Login for ${customer.email}`);
  assert.equal(response.body.data.user.role, 'CUSTOMER');
  assert.equal(response.body.data.user.customerId !== null, true);
  await assertDatabaseIdentity(prisma);
  return {
    user: response.body.data.user,
    token: response.body.data.tokens.accessToken,
  };
}

function withBearer(token) {
  return { Authorization: `Bearer ${token}` };
}

function assertBalancedJournal(journal, reference) {
  assert.ok(journal, `Missing ledger journal ${reference}`);
  assert.equal(journal.status, 'POSTED');
  assert.equal(journal.entries.length, 2);
  const debit = journal.entries
    .filter((entry) => entry.direction === 'DEBIT')
    .reduce((sum, entry) => sum + entry.amountMinor, 0n);
  const credit = journal.entries
    .filter((entry) => entry.direction === 'CREDIT')
    .reduce((sum, entry) => sum + entry.amountMinor, 0n);
  assert.ok(debit > 0n);
  assert.equal(debit, credit, `Journal ${reference} is not balanced`);
  assert.ok(journal.entries.every((entry) => entry.currencyCode === 'USD'));
}

async function main() {
  assertTargetUrl();
  const customers = await readCredentials();
  const [customerA, customerB] = customers;
  assert.ok(customerA && customerB);
  transferPayload.sourceAccountId = customerA.accountId;
  transferPayload.destinationAccountId = customerB.accountId;

  const prisma = createPrismaClient();
  try {
    await assertDatabaseIdentity(prisma);
    const config = loadConfig(process.env);
    const app = createApp({ prisma, config });

    const loginA = await authenticate(app, prisma, customerA);
    const accountsAResponse = await request(app)
      .get('/api/v1/accounts?limit=100')
      .set(withBearer(loginA.token));
    expectStatus(accountsAResponse, 200, 'Customer A account list');
    const accountsA = accountsAResponse.body.data.items;
    assert.ok(accountsA.some((account) => account.id === customerA.accountId));
    assert.ok(!accountsA.some((account) => account.id === customerB.accountId));

    const sourceBeforeResponse = await request(app)
      .get(`/api/v1/accounts/${customerA.accountId}`)
      .set(withBearer(loginA.token));
    expectStatus(sourceBeforeResponse, 200, 'Customer A wallet detail');
    assert.equal(sourceBeforeResponse.body.data.account.currencyCode, 'USD');

    const openingHistoryResponse = await request(app)
      .get('/api/v1/transactions?limit=50')
      .set(withBearer(loginA.token));
    expectStatus(openingHistoryResponse, 200, 'Customer A transaction history');
    assert.ok(
      openingHistoryResponse.body.data.items.some(
        (journal) => journal.referenceId === 'DEMO-OPENING-A-V1',
      ),
    );

    const privateAccountResponse = await request(app)
      .get(`/api/v1/accounts/${customerB.accountId}`)
      .set(withBearer(loginA.token));
    expectStatus(privateAccountResponse, 403, 'Customer A cross-customer account access');

    const loginB = await authenticate(app, prisma, customerB);
    const accountsBResponse = await request(app)
      .get('/api/v1/accounts?limit=100')
      .set(withBearer(loginB.token));
    expectStatus(accountsBResponse, 200, 'Customer B account list');
    assert.ok(
      accountsBResponse.body.data.items.some((account) => account.id === customerB.accountId),
    );
    assert.ok(
      !accountsBResponse.body.data.items.some((account) => account.id === customerA.accountId),
    );

    const destinationBeforeResponse = await request(app)
      .get(`/api/v1/accounts/${customerB.accountId}`)
      .set(withBearer(loginB.token));
    expectStatus(destinationBeforeResponse, 200, 'Customer B wallet detail');
    const sourceBefore = BigInt(sourceBeforeResponse.body.data.balances.ledgerBalanceMinor);
    const destinationBefore = BigInt(
      destinationBeforeResponse.body.data.balances.ledgerBalanceMinor,
    );

    const idempotencyScope = `user:${loginA.user.id}:POST:/api/v1/transfers`.slice(0, 120);
    const existingKey = await prisma.idempotencyKey.findFirst({
      where: { scope: idempotencyScope, key: transferKey },
    });
    const expectedHash = hashRequestPayload(transferPayload);
    if (existingKey) {
      assert.equal(
        existingKey.requestHash,
        expectedHash,
        'Demo transfer key was used for another payload',
      );
      assert.equal(existingKey.status, 'COMPLETED', 'Demo transfer key is not completed');
      assert.equal(sourceBefore, 23_750n);
      assert.equal(destinationBefore, 5_250n);
    } else {
      assert.equal(sourceBefore, 25_000n);
      assert.equal(destinationBefore, 4_000n);
    }

    await assertDatabaseIdentity(prisma);
    const transferResponse = await request(app)
      .post('/api/v1/transfers')
      .set(withBearer(loginA.token))
      .set('Idempotency-Key', transferKey)
      .send(transferPayload);
    assert.ok([200, 201].includes(transferResponse.status));
    assert.equal(transferResponse.body.data.transfer.status, 'COMPLETED');
    assert.equal(transferResponse.body.data.transfer.amountMinor, '1250');
    assert.equal(transferResponse.body.data.transfer.sourceAccountId, customerA.accountId);
    assert.equal(transferResponse.body.data.transfer.destinationAccountId, customerB.accountId);
    await assertDatabaseIdentity(prisma);

    const [sourceAfterResponse, destinationAfterResponse, historyAfterResponse] = await Promise.all(
      [
        request(app).get(`/api/v1/accounts/${customerA.accountId}`).set(withBearer(loginA.token)),
        request(app).get(`/api/v1/accounts/${customerB.accountId}`).set(withBearer(loginB.token)),
        request(app).get('/api/v1/transactions?limit=50').set(withBearer(loginA.token)),
      ],
    );
    expectStatus(sourceAfterResponse, 200, 'Customer A updated wallet balance');
    expectStatus(destinationAfterResponse, 200, 'Customer B updated wallet balance');
    expectStatus(historyAfterResponse, 200, 'Customer A updated transaction history');
    assert.equal(BigInt(sourceAfterResponse.body.data.balances.ledgerBalanceMinor), 23_750n);
    assert.equal(BigInt(sourceAfterResponse.body.data.balances.availableBalanceMinor), 23_750n);
    assert.equal(BigInt(destinationAfterResponse.body.data.balances.ledgerBalanceMinor), 5_250n);
    assert.equal(BigInt(destinationAfterResponse.body.data.balances.availableBalanceMinor), 5_250n);
    assert.ok(
      historyAfterResponse.body.data.items.some(
        (journal) =>
          journal.referenceId === `JRN-${transferResponse.body.data.transfer.referenceId}` &&
          journal.journalType === 'TRANSFER' &&
          journal.entries.some(
            (entry) =>
              entry.accountId === customerA.accountId &&
              entry.direction === 'DEBIT' &&
              entry.amountMinor === '1250',
          ),
      ),
    );

    const journals = await prisma.ledgerJournal.findMany({
      where: { referenceId: { in: ['DEMO-OPENING-A-V1', 'DEMO-OPENING-B-V1'] } },
      include: { entries: true },
    });
    assert.equal(journals.length, 2);
    for (const journal of journals) assertBalancedJournal(journal, journal.referenceId);
    const transferJournal = await prisma.ledgerJournal.findUnique({
      where: { id: transferResponse.body.data.transfer.journalId },
      include: { entries: true },
    });
    assertBalancedJournal(transferJournal, transferResponse.body.data.transfer.referenceId);

    console.log(
      'PASS Customer A login, customer role, own wallet, and opening transaction history',
    );
    console.log('PASS Customer A receives 403 for Customer B private account details');
    console.log('PASS Idempotent USD 12.50 transfer completed between synthetic wallets');
    console.log('PASS Ledger balances are USD 237.50 for A and USD 52.50 for B');
    console.log('PASS Both opening journals and the transfer journal are balanced and POSTED');
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : 'Synthetic demo verification failed.');
  process.exitCode = 1;
});
