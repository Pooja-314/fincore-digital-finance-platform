import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const read = (path) => readFile(resolve('apps/frontend/src', path), 'utf8');

/** Loads a TypeScript module that has no runtime imports. */
async function load(path) {
  const { outputText } = ts.transpileModule(await read(path), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const module = { exports: {} };
  new Function('module', 'exports', outputText)(module, module.exports);
  return module.exports;
}

const transaction = (entries, at = '2026-12-10T12:00:00', status = 'POSTED') => ({
  status,
  postedAt: at,
  createdAt: at,
  entries: entries.map(([direction, amountMinor, currencyCode = 'USD']) => ({
    direction,
    amountMinor,
    currencyCode,
  })),
});

test('formats money exactly, including amounts floating point cannot hold', async () => {
  const { formatMoney } = await load('lib/format.ts');
  assert.equal(formatMoney('5', 'USD', 2), '$0.05');
  assert.equal(formatMoney('123456', 'USD', 2), '$1,234.56');
  assert.equal(formatMoney(-1250n, 'USD', 2), '−$12.50');
  assert.equal(formatMoney('1500', 'JPY'), '¥1,500');
  assert.equal(formatMoney('9007199254740993', 'USD', 2), '$90,071,992,547,409.93');
});

test('accepts amounts below one unit and refuses unusable ones', async () => {
  const { toMinorUnits } = await load('lib/api.ts');
  assert.equal(toMinorUnits('0.50', 2), '50');
  assert.equal(toMinorUnits('12.5', 2), '1250');
  assert.equal(toMinorUnits('7', 0), '7');
  for (const bad of ['0', '0.00', '-1', '1.234', 'abc', '']) {
    assert.throws(() => toMinorUnits(bad, 2), undefined, bad);
  }
});

test('retrying reuses a key, and any change to the request gets a new one', async () => {
  const { createSubmissionKeys } = await load('lib/idempotency.ts');
  let count = 0;
  const keys = createSubmissionKeys(() => `key-${String((count += 1))}`);
  const request = { amountMinor: '100', destinationAccountId: 'b' };
  assert.equal(keys.keyFor(request), 'key-1');
  assert.equal(keys.keyFor({ ...request }), 'key-1');
  assert.equal(keys.keyFor({ ...request, amountMinor: '101' }), 'key-2');
  assert.equal(keys.keyFor(request), 'key-3');
  keys.clear();
  assert.equal(keys.keyFor(request), 'key-4');
});

test('counts money in and out, ignoring own-wallet moves, other currencies and drafts', async () => {
  const { cashFlow, netImpact } = await load('lib/finance.ts');
  const now = new Date('2026-12-11T09:00:00');
  const flow = cashFlow(
    [
      transaction([['CREDIT', '5000']]),
      transaction([['DEBIT', '1250']]),
      transaction([
        ['DEBIT', '300'],
        ['CREDIT', '300'],
      ]),
      transaction([['CREDIT', '999', 'EUR']]),
      transaction([['CREDIT', '999']], '2026-12-10T12:00:00', 'DRAFT'),
      transaction([['CREDIT', '999']], '2026-11-01T12:00:00'),
    ],
    'USD',
    7,
    now,
  );
  assert.deepEqual([flow.inMinor, flow.outMinor, flow.count], [5000n, 1250n, 3]);
  assert.equal(flow.buckets.length, 7);
  assert.equal(flow.buckets[5].inMinor, 5000n);
  assert.equal(cashFlow([], 'USD', 30, now).buckets.length, 10);
  assert.equal(
    netImpact(
      transaction([
        ['DEBIT', '300'],
        ['CREDIT', '300'],
      ]),
    ).kind,
    'internal',
  );
});

test('rebuilds past balances from the current balance and its entries', async () => {
  const { balanceHistory } = await load('lib/finance.ts');
  const points = balanceHistory('23750', [
    { direction: 'DEBIT', amountMinor: '1250', postedAt: 'second' },
    { direction: 'CREDIT', amountMinor: '25000', postedAt: 'first' },
  ]);
  assert.deepEqual(points, [
    { at: 'first', balanceMinor: 25000n },
    { at: 'second', balanceMinor: 23750n },
  ]);
});

test('every API path the screens use exists in the backend contract', async () => {
  const contract = await readFile(resolve('docs/contracts/openapi.yaml'), 'utf8');
  const documented = [...contract.matchAll(/^ {2}(\/\S+):$/gm)].map(([, path]) =>
    path.replace(/\{\w+\}/g, '*'),
  );
  const { ACCOUNTS, TRANSACTIONS, PAYMENTS, RECONCILIATION } = Object.fromEntries(
    [...(await read('lib/queries.ts')).matchAll(/export const ([A-Z]+) = '([^']+)'/g)].map(
      ([, name, path]) => [name, path],
    ),
  );
  for (const path of [
    ACCOUNTS,
    `${ACCOUNTS}/*`,
    `${ACCOUNTS}/*/ledger-entries`,
    TRANSACTIONS,
    PAYMENTS,
    '/api/v1/transfers',
    '/api/v1/transfers/*',
    '/api/v1/auth/login',
    '/api/v1/auth/register',
    '/api/v1/auth/refresh',
    '/api/v1/auth/logout',
    '/api/v1/auth/me',
    RECONCILIATION,
    `${RECONCILIATION}/run`,
    `${RECONCILIATION}/runs`,
    `${RECONCILIATION}/runs/*`,
    `${RECONCILIATION}/runs/*/discrepancies`,
    '/api/v1/admin/notifications/dead-letters',
    '/health',
    '/ready',
  ]) {
    assert.ok(documented.includes(path), `${path} is not in the contract`);
  }
});

test('transfers and deposits send an idempotency key and wait for confirmation', async () => {
  for (const page of ['transfers', 'payments']) {
    const source = await read(`app/(customer)/${page}/page.tsx`);
    assert.match(source, /'Idempotency-Key': keys\.keyFor\(request\)/, page);
    assert.match(source, /<Dialog[\s\S]+title="Confirm/, page);
    // Submitting the form only opens the confirmation.
    const submit = /const submit = handleSubmit\(([\s\S]+?)\n {2}\}\);/.exec(source)?.[1] ?? '';
    assert.ok(submit.includes('setReview('), page);
    assert.ok(!submit.includes('.mutate('), page);
  }
});

test('staff and customer areas are guarded, and the disclaimer is shown', async () => {
  assert.match(await read('app/(customer)/layout.tsx'), /<RequireUser area="customer">/);
  assert.match(await read('app/ops/layout.tsx'), /<RequireUser area="staff">/);
  const disclaimer = (await read('components/brand.tsx')).replace(/\s+/g, ' ');
  assert.ok(
    disclaimer.includes(
      'FinCore is an educational financial simulation. No real money or banking services are involved.',
    ),
  );
  for (const file of [
    'components/customer-shell.tsx',
    'components/ops-shell.tsx',
    'app/(auth)/layout.tsx',
  ]) {
    assert.match(await read(file), /<Disclaimer/, file);
  }
});
