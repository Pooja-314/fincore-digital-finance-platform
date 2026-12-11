/* global console, process */
/**
 * Browser tests for the screens, against the mock API in mock-api.mjs.
 *
 *   npm install --no-save playwright-core
 *   npm run build --workspace @fincore/frontend
 *   npm start --workspace @fincore/frontend        # leave running, with port 4000 free
 *   node apps/frontend/e2e/run.mjs
 *
 * Uses the installed Chrome, or the browser named in CHROME_PATH. These show how the
 * screens behave. They are not evidence about the real backend.
 */
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { createMockApi, EMAILS, PASSWORD } from './mock-api.mjs';

const ORIGIN = 'http://localhost:3000';
const { server, state } = createMockApi();
await new Promise((done) => server.listen(4000, done));
const browser = await chromium.launch(
  process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' },
);
let failed = 0;

async function check(name, email, run, viewport = { width: 1280, height: 900 }) {
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  const problems = [];
  page.on('pageerror', (error) => problems.push(error.message));
  try {
    await page.goto(`${ORIGIN}/login`);
    if (email) {
      await page.getByLabel('Email').fill(email);
      await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
      await page.getByRole('button', { name: 'Sign in' }).click();
      await page.waitForURL(/\/(dashboard|ops)$/);
    }
    await run(page);
    assert.deepEqual(problems, []);
    console.log(`PASS  ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL  ${name}\n      ${error.message.split('\n').slice(0, 4).join('\n      ')}`);
  } finally {
    state.delayMs = 0;
    state.down = false;
    await context.close();
  }
}

const sees = (page, text) => page.getByText(text).first().waitFor({ timeout: 5000 });
const open = (page, path) => page.goto(`${ORIGIN}${path}`);
const WALLET_B = '00000000-0000-4000-8000-000000000102';

async function fillTransfer(page, amount, name = '') {
  await open(page, '/transfers');
  await page.getByLabel('To').selectOption('new');
  await page.getByLabel('Their account ID').fill(WALLET_B);
  await page.getByLabel('Name').fill(name);
  await page.getByLabel('Amount').fill(amount);
  await page.getByRole('button', { name: 'Review transfer' }).click();
}

await check('signed-out visitors are sent to sign in', null, async (page) => {
  for (const path of ['/dashboard', '/transfers', '/ops']) {
    await open(page, path);
    await page.waitForURL(`${ORIGIN}/login`);
  }
});

await check('a wrong password is explained and stays on the page', null, async (page) => {
  await page.getByLabel('Email').fill(EMAILS.a);
  await page.getByLabel('Password', { exact: true }).fill('wrong');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await sees(page, 'That email and password do not match.');
});

await check('the dashboard shows the API balance and activity', EMAILS.a, async (page) => {
  await sees(page, 'Available balance');
  await sees(page, '$4,977.00');
  await sees(page, 'Coffee');
  await sees(page, 'No real money or banking services are involved.');
});

await check('transactions open and can be filtered', EMAILS.a, async (page) => {
  await open(page, '/transactions');
  await page.getByRole('button', { name: /Coffee/ }).click();
  await page.getByRole('dialog').getByText('Ledger journal').waitFor();
  await page.keyboard.press('Escape');
  await page.getByLabel('Type').selectOption('DEPOSIT');
  await page.getByRole('button', { name: /Coffee/ }).waitFor({ state: 'detached' });
  await sees(page, 'Mock opening balance');
});

await check('a transfer is confirmed, sent once and shown', EMAILS.a, async (page) => {
  const before = state.posts;
  state.delayMs = 400;
  await fillTransfer(page, '25.50', 'Mock friend');
  const dialog = page.getByRole('dialog');
  await dialog.getByText('$25.50').waitFor();
  assert.equal(state.posts, before, 'nothing may be sent before confirmation');
  await dialog.getByRole('button', { name: 'Send now' }).dblclick();
  await sees(page, '$25.50 sent');
  assert.equal(state.posts, before + 1, 'a double click must send once');
  state.delayMs = 0;
  await page.getByRole('link', { name: 'View transfer' }).click();
  await sees(page, 'Completed');
  await open(page, '/transfers');
  await page.getByLabel('To').selectOption({ label: 'Mock friend' });
});

await check('retrying after a lost response does not send twice', EMAILS.a, async (page) => {
  const before = state.posts;
  let drop = true;
  await page.route('**/api/v1/transfers', async (route) => {
    if (drop && route.request().method() === 'POST') {
      drop = false;
      await route.fetch(); // The API acts on it, but the browser never hears back.
      await route.abort();
    } else {
      await route.continue();
    }
  });
  await fillTransfer(page, '1.00');
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Send now' }).click();
  await sees(page, 'The FinCore API cannot be reached.');
  await dialog.getByRole('button', { name: 'Try again' }).click();
  await sees(page, '$1.00 sent');
  assert.equal(state.posts, before + 1);
});

await check('bad transfers are stopped before sending', EMAILS.a, async (page) => {
  await fillTransfer(page, '999999');
  await sees(page, 'This is more than the available balance.');
  await page.getByLabel('Amount').fill('1.234');
  await page.getByRole('button', { name: 'Review transfer' }).click();
  await sees(page, 'at most 2 decimal places');
  await page.getByLabel('Their account ID').fill('not-an-id');
  await page.getByRole('button', { name: 'Review transfer' }).click();
  await sees(page, 'Enter the full account ID');
  assert.equal(await page.getByRole('dialog').count(), 0);
});

await check('deposits show as pending, or as declined', EMAILS.a, async (page) => {
  await open(page, '/payments');
  for (const [decline, message] of [
    [false, 'is pending.'],
    [true, 'Deposit declined.'],
  ]) {
    await page.getByLabel('Amount').fill('5');
    await page.getByLabel(/Simulate a decline/).setChecked(decline);
    await page.getByRole('button', { name: 'Review deposit' }).click();
    await page.getByRole('button', { name: 'Start deposit' }).click();
    await sees(page, message);
  }
});

await check('a customer cannot open the operations console', EMAILS.a, async (page) => {
  for (const path of ['/ops', '/ops/reconciliation', '/ops/notifications']) {
    await open(page, path);
    await sees(page, 'This area is for FinCore staff');
  }
});

await check('a risk analyst can review and run reconciliation', EMAILS.analyst, async (page) => {
  await sees(page, '1 critical, 3 warnings');
  const before = state.runs.length;
  await page.getByRole('button', { name: 'Run reconciliation' }).click();
  await page.getByRole('button', { name: 'Run now' }).click();
  await page.waitForURL(/\/ops\/reconciliation\/.+/);
  await sees(page, 'Amount mismatch');
  assert.equal(state.runs.length, before + 1);
  await open(page, '/ops/reconciliation?view=history');
  await sees(page, 'Saved runs');
});

await check('support sees notifications but not reconciliation', EMAILS.support, async (page) => {
  await sees(page, '3 undelivered');
  assert.equal(await page.getByRole('link', { name: 'Reconciliation' }).count(), 0);
  await open(page, '/ops/reconciliation');
  await sees(page, 'You do not have access to reconciliation');
});

await check('staff are kept out of customer pages', EMAILS.analyst, async (page) => {
  await open(page, '/transfers');
  await page.waitForURL(`${ORIGIN}/ops`);
});

await check('a new account starts with an empty wallet list', null, async (page) => {
  await open(page, '/register');
  await page.getByLabel('Full name').fill('Mock Person');
  await page.getByLabel('Email').fill('mock.person@fincore.example');
  await page.getByLabel('Password').fill('short');
  await page.getByRole('button', { name: 'Create account' }).click();
  await sees(page, 'Use at least 12 characters.');
  await page.getByLabel('Password').fill('Long-Enough-Passw0rd!');
  await page.getByRole('button', { name: 'Create account' }).click();
  await sees(page, 'No wallet yet');
});

await check('an ended session returns to sign in', EMAILS.a, async (page) => {
  state.tokens.clear();
  await page.route('**/auth/refresh', (route) => route.fulfill({ status: 401, json: {} }));
  await page.reload();
  await sees(page, 'Your session ended.');
});

await check('an outage shows an error without signing out', EMAILS.a, async (page) => {
  state.down = true;
  await page.reload();
  await sees(page, 'The FinCore API cannot be reached.');
  state.down = false;
  await page.getByRole('button', { name: 'Try again' }).click();
  await sees(page, 'Available balance');
});

await check(
  'the assistant answers with sources and a read-only transfer lookup',
  EMAILS.a,
  async (page) => {
    await open(page, '/assistant');
    await page.getByLabel('Your question').fill('How are transfers kept idempotent?');
    await page.getByRole('button', { name: 'Ask' }).click();
    await sees(page, 'Creating a transfer requires an Idempotency-Key header. [1]');
    await sees(page, 'docs/architecture/transfers-and-analytics.md');
    await page.getByLabel('Your question').fill(`transfer ${WALLET_B}`);
    await page.getByRole('button', { name: 'Ask' }).click();
    await sees(page, 'You are not authorized to view that transfer.');
    await sees(page, 'Read-only transfer lookup: forbidden');
  },
);

await check('signing out clears the session', EMAILS.a, async (page) => {
  await page.getByRole('button', { name: 'Sign out' }).first().click();
  await page.waitForURL(`${ORIGIN}/login`);
  assert.equal(await page.evaluate('sessionStorage.length'), 0);
});

for (const [size, width] of [
  ['phone', 390],
  ['tablet', 820],
  ['desktop', 1440],
]) {
  const fits = (paths) => async (page) => {
    for (const path of paths) {
      await open(page, path);
      await page.waitForLoadState('networkidle');
      const overflow = await page.evaluate(
        'Math.max(0, ...[...document.querySelectorAll("main section")].map((e) => e.getBoundingClientRect().right), document.documentElement.scrollWidth) - innerWidth',
      );
      assert.ok(overflow <= 0, `${path} is ${String(overflow)}px too wide`);
    }
  };
  const viewport = { width, height: 900 };
  await check(
    `customer pages fit a ${size}`,
    EMAILS.a,
    fits(['/dashboard', '/accounts', '/transfers', '/payments', '/transactions', '/assistant']),
    viewport,
  );
  await check(
    `operations pages fit a ${size}`,
    EMAILS.analyst,
    fits(['/ops', '/ops/reconciliation', '/ops/activity', '/ops/notifications', '/ops/assistant']),
    viewport,
  );
}

await browser.close();
console.log(failed === 0 ? '\nAll browser checks passed.' : `\n${String(failed)} failed.`);
process.exit(failed === 0 ? 0 : 1);
