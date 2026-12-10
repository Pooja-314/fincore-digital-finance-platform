/* global Response, Headers, URL, setImmediate */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const modulePath = resolve('apps/frontend/src/lib/api.ts');
const source = await readFile(modulePath, 'utf8');
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

async function loadApi() {
  const { default: Module } = await import('node:module');
  const apiModule = new Module(modulePath);
  apiModule.filename = modulePath;
  apiModule.paths = Module._nodeModulePaths(resolve('apps/frontend'));
  apiModule._compile(compiled, modulePath);
  return apiModule.exports;
}

function installSessionStorage() {
  const data = new Map();
  globalThis.window = {
    sessionStorage: {
      getItem: (key) => data.get(key) ?? null,
      setItem: (key, value) => data.set(key, value),
      removeItem: (key) => data.delete(key),
    },
  };
  return data;
}

test('rotates an expiring refresh token once when dashboard requests race', async () => {
  installSessionStorage();
  const api = await loadApi();
  api.saveSession({
    accessToken: 'old-access',
    tokenType: 'Bearer',
    expiresInSeconds: 0,
    refreshToken: 'old-refresh-token-long-enough',
    refreshExpiresAt: new Date(Date.now() + 60_000).toISOString(),
  });

  let releaseRefresh;
  const refreshGate = new Promise((resolve) => {
    releaseRefresh = resolve;
  });
  let refreshCalls = 0;
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).endsWith('/api/v1/auth/refresh')) {
      refreshCalls += 1;
      await refreshGate;
      return Response.json({
        data: {
          tokens: {
            accessToken: 'new-access',
            tokenType: 'Bearer',
            expiresInSeconds: 900,
            refreshToken: 'new-refresh-token-long-enough',
            refreshExpiresAt: new Date(Date.now() + 60_000).toISOString(),
          },
        },
      });
    }
    assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer new-access');
    return Response.json({ data: { ok: true } });
  };

  const first = api.apiRequest('/api/v1/accounts?limit=100');
  const second = api.apiRequest('/api/v1/transactions?limit=50');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(refreshCalls, 1, 'concurrent requests must share one token rotation');
  releaseRefresh();
  await Promise.all([first, second]);
});

test('a delayed 401 reuses the session rotated by another request', async () => {
  installSessionStorage();
  const api = await loadApi();
  api.saveSession({
    accessToken: 'old-access',
    tokenType: 'Bearer',
    expiresInSeconds: 900,
    refreshToken: 'old-refresh-token-long-enough',
    refreshExpiresAt: new Date(Date.now() + 60_000).toISOString(),
  });

  let releaseDelayed401;
  const delayed401 = new Promise((resolve) => {
    releaseDelayed401 = resolve;
  });
  let refreshCalls = 0;
  const oldRefreshTokens = [];
  const requestTokens = new Map();
  globalThis.fetch = async (url, init = {}) => {
    const path = new URL(String(url)).pathname;
    const token = new Headers(init.headers).get('Authorization');
    if (path === '/api/v1/auth/refresh') {
      refreshCalls += 1;
      oldRefreshTokens.push(JSON.parse(init.body).refreshToken);
      return Response.json({
        data: {
          tokens: {
            accessToken: 'new-access',
            tokenType: 'Bearer',
            expiresInSeconds: 900,
            refreshToken: 'new-refresh-token-long-enough',
            refreshExpiresAt: new Date(Date.now() + 60_000).toISOString(),
          },
        },
      });
    }

    const count = (requestTokens.get(path) ?? 0) + 1;
    requestTokens.set(path, count);
    if (path.endsWith('/slow') && count === 1) {
      await delayed401;
      return Response.json(
        { error: { code: 'UNAUTHORIZED', message: 'Expired' } },
        { status: 401 },
      );
    }
    if (count === 1) {
      return Response.json(
        { error: { code: 'UNAUTHORIZED', message: 'Expired' } },
        { status: 401 },
      );
    }
    assert.equal(token, 'Bearer new-access', 'retry must use the rotated access token');
    return Response.json({ data: { ok: true } });
  };

  const slow = api.apiRequest('/api/v1/slow');
  const fast = api.apiRequest('/api/v1/fast');
  await fast;
  releaseDelayed401();
  await slow;

  assert.equal(refreshCalls, 1);
  assert.deepEqual(oldRefreshTokens, ['old-refresh-token-long-enough']);
  assert.equal(requestTokens.get('/api/v1/slow'), 2);
  assert.equal(requestTokens.get('/api/v1/fast'), 2);
});

test('frontend request and response projections match Assessment 01 backend contracts', async () => {
  const page = await readFile(resolve('apps/frontend/src/app/page.tsx'), 'utf8');
  const accounts = await readFile(resolve('apps/backend/src/routes/accounts.routes.ts'), 'utf8');
  const transactions = await readFile(
    resolve('apps/backend/src/routes/transactions.routes.ts'),
    'utf8',
  );
  const transfers = await readFile(resolve('apps/backend/src/routes/transfers.routes.ts'), 'utf8');
  const transferService = await readFile(
    resolve('apps/backend/src/services/transfer.service.ts'),
    'utf8',
  );

  assert.match(page, /apiRequest<AccountsResponse>\('\/api\/v1\/accounts\?limit=100'\)/);
  assert.match(accounts, /data: \{ items \}/);
  assert.match(page, /apiRequest<AccountResponse>\(`\/api\/v1\/accounts\/\$\{account\.id\}`\)/);
  assert.match(accounts, /data: \{\s*account,\s*balances:/);
  assert.match(page, /apiRequest<TransactionsResponse>\('\/api\/v1\/transactions\?limit=50'\)/);
  assert.match(transactions, /data: \{ items \}/);
  assert.match(page, /amountMinor: minorAmount/);
  assert.match(page, /headers: \{ 'Idempotency-Key': requestKey \}/);
  assert.match(transfers, /req\.header\('idempotency-key'\)/i);
  assert.match(transferService, /data:\s*\{\s*transfer:/);
});

test('changing any transfer payload input clears the key so the next payload gets a new one', async () => {
  const page = await readFile(resolve('apps/frontend/src/app/page.tsx'), 'utf8');

  for (const setter of [
    'setSourceAccountId',
    'setDestinationAccountId',
    'setAmount',
    'setDescription',
  ]) {
    assert.match(
      page,
      new RegExp(
        `idempotencyKey\\.current = null;\\s*transferMutation\\.reset\\(\\);\\s*${setter}\\(event\\.target\\.value\\)`,
      ),
      `${setter} must reset the mutation and key before changing the payload`,
    );
  }

  assert.match(
    page,
    /const requestKey = idempotencyKey\.current \?\? crypto\.randomUUID\(\);\s*idempotencyKey\.current = requestKey;/,
  );
  assert.match(page, /onSuccess: async \(transfer\) => \{[\s\S]*?idempotencyKey\.current = null;/);
});

test('frontend uses Bearer auth, refresh/logout JSON contracts, and clears local credentials on sign out', async () => {
  const apiSource = await readFile(modulePath, 'utf8');
  const authRoutes = await readFile(resolve('apps/backend/src/routes/auth.routes.ts'), 'utf8');
  const authService = await readFile(resolve('apps/backend/src/services/auth.service.ts'), 'utf8');

  assert.match(apiSource, /headers\.set\('Authorization', `Bearer \$\{token\}`\)/);
  assert.match(apiSource, /JSON\.stringify\(\{ refreshToken: session\.refreshToken \}\)/);
  assert.match(authRoutes, /rotateRefreshSession\(prisma, config/);
  assert.match(authRoutes, /logoutRefreshSession\(prisma/);
  assert.match(authService, /AUTH_REFRESH_REUSE_DETECTED/);
  assert.match(
    authService,
    /updateMany\(\{\s*where: \{ familyId: session\.family_id, revokedAt: null \}/,
  );
  assert.match(apiSource, /finally \{\s*clearSession\(\);\s*\}/);
});
