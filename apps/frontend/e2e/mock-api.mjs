/* global console, process, URL, Buffer, setTimeout */
/**
 * A stand-in for the FinCore API, for browser tests and screenshots. It holds invented data
 * in memory and follows the response shapes in docs/contracts/openapi.yaml. It is not the
 * backend: it proves how the screens behave, not that transfers or ledgers are correct.
 *
 *   node apps/frontend/e2e/mock-api.mjs            # http://localhost:4000
 */
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';

export const PASSWORD = 'mock-only-Passw0rd!';
export const EMAILS = {
  a: 'mock.a@fincore.example',
  b: 'mock.b@fincore.example',
  empty: 'mock.empty@fincore.example',
  analyst: 'mock.analyst@fincore.example',
  support: 'mock.support@fincore.example',
};

export function createMockApi({ rich = true, origin = 'http://localhost:3000' } = {}) {
  const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const ago = (days, hours = 0) =>
    new Date(Date.now() - days * 86_400_000 - hours * 3_600_000).toISOString();
  const user = (n, email, role, fullName, hasCustomer = true) => ({
    id: uuid(n),
    email,
    role,
    customerId: fullName && hasCustomer ? uuid(n + 10) : null,
    isActive: true,
    createdAt: ago(120),
    ...(fullName ? { customer: { fullName } } : {}),
  });
  const users = [
    user(1, EMAILS.a, 'CUSTOMER', 'Mock Customer A'),
    user(2, EMAILS.b, 'CUSTOMER', 'Mock Customer B'),
    user(3, EMAILS.empty, 'CUSTOMER', 'Mock Newcomer'),
    user(4, EMAILS.analyst, 'RISK_ANALYST'),
    user(5, EMAILS.support, 'SUPPORT'),
  ];
  const currency = { code: 'USD', name: 'US Dollar', minorUnits: 2 };
  const account = (n, owner, accountNumber, extra = {}) => ({
    id: uuid(n),
    accountNumber,
    customerId: owner === null ? null : uuid(owner + 10),
    accountType: 'CUSTOMER_WALLET',
    normalBalance: 'CREDIT',
    currencyCode: 'USD',
    status: 'ACTIVE',
    createdAt: ago(120),
    currency,
    ...extra,
  });
  const accounts = [
    account(101, 1, 'MOCK-WALLET-A-USD'),
    account(102, 2, 'MOCK-WALLET-B-USD'),
    account(100, null, 'MOCK-TREASURY', { accountType: 'SYSTEM_TREASURY', normalBalance: 'DEBIT' }),
    ...(rich
      ? [
          account(103, 1, 'MOCK-WALLET-A-EUR', {
            currencyCode: 'EUR',
            currency: { code: 'EUR', name: 'Euro', minorUnits: 2 },
          }),
        ]
      : []),
  ];
  const [walletA, walletB, treasury, euro] = accounts;
  const state = {
    journals: [],
    transfers: [],
    payments: [],
    runs: [],
    keys: new Map(),
    tokens: new Map(),
    posts: 0,
    delayMs: 0,
    down: false,
  };

  function post(from, to, amount, journalType, description, at = new Date().toISOString()) {
    const id = randomUUID();
    const entry = (accountId, direction, lineNumber) => ({
      id: randomUUID(),
      accountId,
      direction,
      amountMinor: String(amount),
      currencyCode: from.currencyCode,
      lineNumber,
    });
    const journal = {
      id,
      referenceId: `${journalType.slice(0, 3)}-${id.slice(0, 8).toUpperCase()}`,
      journalType,
      status: 'POSTED',
      description,
      reversalOfJournalId: null,
      postedAt: at,
      createdAt: at,
      correlationId: randomUUID(),
      entries: [entry(from.id, 'DEBIT', 1), entry(to.id, 'CREDIT', 2)],
    };
    state.journals.unshift(journal);
    state.journals.sort((x, y) => y.postedAt.localeCompare(x.postedAt));
    return journal;
  }
  const payment = (amount, status, at, failureReason = null) => {
    const id = randomUUID();
    const row = {
      id,
      referenceId: `PAY-${id.slice(0, 12).toUpperCase()}`,
      accountId: walletA.id,
      providerName: 'sandbox_mock',
      providerMode: 'MOCK_SANDBOX',
      providerReference: status === 'FAILED' ? null : `SBX-${id.slice(0, 12)}`,
      amountMinor: String(amount),
      currencyCode: 'USD',
      status,
      journalId: null,
      failureReason,
      description: 'Sandbox wallet deposit',
      correlationId: randomUUID(),
      createdAt: at,
    };
    state.payments.unshift(row);
    return row;
  };

  if (rich) {
    post(treasury, walletA, 420_000, 'DEPOSIT', 'Mock opening balance', ago(88));
    post(treasury, walletB, 60_000, 'DEPOSIT', 'Mock opening balance', ago(88, 1));
    post(
      { ...treasury, currencyCode: 'EUR' },
      euro,
      81_250,
      'DEPOSIT',
      'Mock opening balance',
      ago(80),
    );
    const moves = [
      [61, -36_500, 'Studio rent share'],
      [54, 52_000, 'Mock invoice 1042'],
      [47, -18_940, 'Team lunch'],
      [40, -42_000, 'Equipment share'],
      [33, 125_000, 'Mock invoice 1043'],
      [27, -64_500, 'Studio rent share'],
      [24, 38_000, 'Workshop fee'],
      [20, -12_275, 'Printing'],
      [17, 20_000, 'Refund from a friend'],
      [14, -58_000, 'Conference tickets'],
      [11, 96_000, 'Mock invoice 1044'],
      [8, -23_410, 'Travel'],
      [6, 15_000, 'Book club'],
      [5, -8_825, 'Taxi share'],
      [3, 44_000, 'Workshop fee'],
      [2, -31_600, 'Groceries share'],
      [0, -1_250, 'Coffee'],
    ];
    for (const [days, amount, description] of moves) {
      const [from, to] = amount < 0 ? [walletA, walletB] : [walletB, walletA];
      post(from, to, Math.abs(amount), 'TRANSFER', description, ago(days, days % 5));
    }
    payment(50_000, 'SUCCEEDED', ago(30));
    payment(7_500, 'FAILED', ago(12), 'Simulated provider decline');
    payment(12_000, 'PENDING', ago(0, 3));
  } else {
    post(
      treasury,
      walletA,
      25_000,
      'DEPOSIT',
      'Synthetic demo opening balance — Customer A',
      ago(0, 9),
    );
    post(
      treasury,
      walletB,
      4_000,
      'DEPOSIT',
      'Synthetic demo opening balance — Customer B',
      ago(0, 9),
    );
    post(walletA, walletB, 1_250, 'TRANSFER', 'Synthetic demo transfer to Customer B', ago(0, 8));
  }

  const balanceOf = (id) =>
    state.journals
      .flatMap(({ entries }) => entries)
      .filter(({ accountId }) => accountId === id)
      .reduce((sum, e) => sum + (e.direction === 'CREDIT' ? 1n : -1n) * BigInt(e.amountMinor), 0n);

  const finding = (type, severity, details, withPayment = true) => ({
    type,
    severity,
    paymentId: withPayment ? randomUUID() : null,
    webhookEventId: randomUUID(),
    accountId: null,
    journalId: null,
    providerReference: `SBX-${randomUUID().slice(0, 12)}`,
    details,
    evidence: {},
    fingerprint: randomUUID(),
  });
  const findings = rich
    ? [
        finding(
          'AMOUNT_MISMATCH',
          'CRITICAL',
          'Mock event reports 77 minor units for a payment of 12000 minor units',
        ),
        finding(
          'DUPLICATE_PROVIDER_REFERENCE',
          'WARNING',
          'Multiple payment.succeeded webhook events (3) observed for one mock payment',
        ),
        finding(
          'DUPLICATE_PROVIDER_REFERENCE',
          'WARNING',
          'Multiple payment.succeeded webhook events (2) observed for one mock payment',
        ),
        finding(
          'STALE_WEBHOOK',
          'WARNING',
          'Mock webhook event has waited longer than the allowed time',
          false,
        ),
      ]
    : [];
  const totals = (list) => ({
    asOf: new Date().toISOString(),
    totalPaymentsExamined: state.payments.length,
    totalWebhookEventsExamined: rich ? 9 : 0,
    totalLedgerJournalsExamined: state.journals.length,
    matchedRecords: Math.max(0, state.payments.length - 2),
    discrepancyCount: list.length,
    criticalCount: list.filter(({ severity }) => severity === 'CRITICAL').length,
    warningCount: list.filter(({ severity }) => severity === 'WARNING').length,
    infoCount: 0,
    truncated: false,
    droppedDiscrepancyCount: 0,
    reportVersion: 'mock',
  });
  const addRun = (list, at = new Date().toISOString(), status = 'COMPLETED') => {
    const run = {
      ...totals(list),
      id: randomUUID(),
      status,
      trigger: 'MANUAL',
      startedAt: at,
      completedAt: at,
      createdAt: at,
      correlationId: randomUUID(),
      failureReason: status === 'FAILED' ? 'Mock failure' : null,
      findings: list,
    };
    state.runs.unshift(run);
    return run;
  };
  if (rich) {
    for (const [days, count] of [
      [13, 2],
      [12, 2],
      [10, 1],
      [9, 3],
      [7, 0],
      [6, 1],
      [4, 2],
      [3, 4],
      [1, 3],
    ]) {
      addRun(findings.slice(0, count).reverse(), ago(days));
    }
    addRun([], ago(0, 5), 'FAILED');
  }
  const deadLetters = rich
    ? [1, 2, 3].map((n) => ({
        id: uuid(900 + n),
        eventType: ['PAYMENT_INITIATED', 'PAYMENT_FAILED', 'PAYMENT_SUCCEEDED'][n - 1],
        channel: 'EMAIL',
        recipientAccountId: walletA.id,
        resourceType: 'PAYMENT',
        resourceId: randomUUID(),
        attemptCount: 5,
        maxAttempts: 5,
        deadLetteredAt: ago(n),
        createdAt: ago(n, 2),
        updatedAt: ago(n),
        correlationId: randomUUID(),
      }))
    : [];

  class HttpError extends Error {
    constructor(status, code, message) {
      super(message);
      Object.assign(this, { status, code });
    }
  }
  const login = (found) => {
    const accessToken = randomUUID();
    state.tokens.set(accessToken, found);
    return {
      user: found,
      tokens: {
        accessToken,
        tokenType: 'Bearer',
        expiresInSeconds: 900,
        refreshToken: `${randomUUID()}${randomUUID()}`,
        refreshExpiresAt: ago(-7),
      },
    };
  };
  const list = (items, query) => {
    const page = Number(query.get('page') ?? 1);
    const limit = Number(query.get('limit') ?? 20);
    return {
      data: { items: items.slice((page - 1) * limit, page * limit) },
      pagination: { page, limit, total: items.length, totalPages: Math.ceil(items.length / limit) },
    };
  };

  function route(method, url, body, headers) {
    const path = url.pathname;
    const query = url.searchParams;
    const is = (pattern) => new RegExp(`^${pattern}$`).exec(path);
    if (path === '/health') return [200, { status: 'ok' }];
    if (path === '/ready') return [200, { status: 'ready' }];
    if (path === '/api/v1/auth/login') {
      const found = users.find(({ email }) => email === body.email);
      if (!found || body.password !== PASSWORD) {
        throw new HttpError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
      }
      return [200, { data: login(found) }];
    }
    if (path === '/api/v1/auth/register') {
      const created = user(users.length + 20, body.email, 'CUSTOMER', body.fullName);
      users.push(created);
      return [201, { data: login(created) }];
    }
    if (path === '/api/v1/auth/logout') return [200, { data: { loggedOut: true } }];

    const auth = state.tokens.get((headers.authorization ?? '').slice(7));
    if (!auth)
      throw new HttpError(401, 'UNAUTHORIZED', 'Missing or malformed Authorization header');
    const staff = auth.role !== 'CUSTOMER';
    const mine = (row) => staff || row?.customerId === auth.customerId;
    const owned = accounts.filter(mine);
    const requireStaff = (...roles) => {
      if (!roles.includes(auth.role)) {
        throw new HttpError(403, 'FORBIDDEN', 'Insufficient role permissions for this resource');
      }
    };
    const once = (create) => {
      const key = headers['idempotency-key'];
      if (!key) throw new HttpError(400, 'VALIDATION_ERROR', 'Idempotency-Key header is required');
      const saved = state.keys.get(key);
      if (saved) return saved;
      const result = create();
      state.keys.set(key, result);
      return result;
    };

    if (path === '/api/v1/auth/me') return [200, { data: { user: auth } }];
    if (path === '/api/v1/assistant/chat' && method === 'POST') {
      // Stand-in for the analytics service: the real retrieval is tested in pytest.
      const transferQuestion = /transfer\s+[0-9a-f-]{36}/i.test(body?.question ?? '');
      return [
        200,
        {
          data: transferQuestion
            ? {
                answer: 'You are not authorized to view that transfer.',
                provider: 'mock',
                citations: [],
                tool_calls: [{ name: 'get_transfer_status', outcome: 'forbidden' }],
              }
            : {
                answer: 'Creating a transfer requires an Idempotency-Key header. [1]',
                provider: 'mock',
                citations: [
                  {
                    id: 1,
                    source: 'docs/architecture/transfers-and-analytics.md',
                    heading: 'Endpoints',
                    excerpt: 'Requires Idempotency-Key header',
                  },
                ],
                tool_calls: [],
              },
        },
      ];
    }
    if (path === '/api/v1/accounts') {
      return [
        200,
        list(
          owned.map(({ currency: _currency, ...row }) => row),
          query,
        ),
      ];
    }
    let match = is('/api/v1/accounts/([^/]+)');
    if (match) {
      const found = accounts.find(({ id }) => id === match[1]);
      if (!found) throw new HttpError(404, 'NOT_FOUND', 'Financial account not found');
      if (!mine(found))
        throw new HttpError(
          403,
          'FORBIDDEN',
          'You are not authorized to access this customer resource',
        );
      const ledger = balanceOf(found.id);
      const held = rich && found === walletA ? 15_000n : 0n;
      return [
        200,
        {
          data: {
            account: found,
            balances: {
              ledgerBalanceMinor: String(ledger),
              activeHoldsMinor: String(held),
              availableBalanceMinor: String(ledger - held),
            },
          },
        },
      ];
    }
    match = is('/api/v1/accounts/([^/]+)/ledger-entries');
    if (match) {
      const direction = query.get('direction');
      const rows = state.journals.flatMap(({ id, entries, postedAt, ...journal }) =>
        entries
          .filter((e) => e.accountId === match[1] && (!direction || e.direction === direction))
          .map((e) => ({ ...e, journalId: id, postedAt, journal })),
      );
      return [200, list(rows, query)];
    }
    if (path === '/api/v1/transactions') {
      const ids = new Set(owned.map(({ id }) => id));
      const rows = state.journals
        .filter((j) => !query.get('journalType') || j.journalType === query.get('journalType'))
        .filter((j) => !query.get('status') || j.status === query.get('status'))
        .map((j) => ({ ...j, entries: j.entries.filter((e) => staff || ids.has(e.accountId)) }))
        .filter((j) =>
          j.entries.some((e) => !query.get('accountId') || e.accountId === query.get('accountId')),
        );
      return [200, list(rows, query)];
    }
    if (path === '/api/v1/transfers' && method === 'POST') {
      return once(() => {
        const from = accounts.find(({ id }) => id === body.sourceAccountId);
        const to = accounts.find(({ id }) => id === body.destinationAccountId);
        if (!from || !to) throw new HttpError(404, 'NOT_FOUND', 'Destination account not found');
        if (balanceOf(from.id) < BigInt(body.amountMinor)) {
          throw new HttpError(422, 'INSUFFICIENT_FUNDS', 'Insufficient available balance');
        }
        state.posts += 1;
        const journal = post(from, to, body.amountMinor, 'TRANSFER', body.description);
        const transfer = {
          ...body,
          id: randomUUID(),
          referenceId: journal.referenceId,
          status: 'COMPLETED',
          journalId: journal.id,
          reversalJournalId: null,
          correlationId: journal.correlationId,
          createdAt: journal.createdAt,
        };
        state.transfers.push(transfer);
        return [201, { data: { transfer } }];
      });
    }
    match = is('/api/v1/transfers/([^/]+)');
    if (match) {
      const transfer = state.transfers.find(({ id }) => id === match[1]);
      if (!transfer) throw new HttpError(404, 'NOT_FOUND', 'Transfer not found');
      return [200, { data: { transfer } }];
    }
    if (path === '/api/v1/payments' && method === 'POST') {
      return once(() => {
        const row = payment(
          body.amountMinor,
          body.simulateFailure ? 'FAILED' : 'PENDING',
          new Date().toISOString(),
          body.simulateFailure ? 'Simulated provider decline' : null,
        );
        return [body.simulateFailure ? 422 : 201, { data: { payment: row } }];
      });
    }
    if (path === '/api/v1/payments') {
      const ids = new Set(owned.map(({ id }) => id));
      return [
        200,
        list(
          state.payments.filter(
            (p) =>
              ids.has(p.accountId) && (!query.get('status') || p.status === query.get('status')),
          ),
          query,
        ),
      ];
    }
    if (path === '/api/v1/admin/notifications/dead-letters') {
      requireStaff('ADMIN', 'SUPPORT', 'RISK_ANALYST');
      return [200, list(deadLetters, query)];
    }
    if (path.startsWith('/api/v1/admin/reconciliation')) {
      requireStaff('ADMIN', 'RISK_ANALYST');
      if (path.endsWith('/reconciliation')) {
        return [
          200,
          {
            data: {
              report: {
                ...totals(findings),
                generatedAt: new Date().toISOString(),
                discrepancies: findings,
              },
            },
          },
        ];
      }
      if (path.endsWith('/run')) {
        return once(() => {
          const run = addRun(findings);
          return [200, { data: { runId: run.id, run, report: {}, replayed: false } }];
        });
      }
      if (path.endsWith('/runs')) return [200, list(state.runs, query)];
      match = is('/api/v1/admin/reconciliation/runs/([^/]+)(/discrepancies)?');
      const run = state.runs.find(({ id }) => id === match?.[1]);
      if (!run) throw new HttpError(404, 'NOT_FOUND', 'Reconciliation run not found');
      if (match[2])
        return [
          200,
          list(
            run.findings.filter(
              (f) => !query.get('severity') || f.severity === query.get('severity'),
            ),
            query,
          ),
        ];
      return [200, { data: { run, report: null } }];
    }
    throw new HttpError(404, 'NOT_FOUND', `Route ${method} ${path} not found`);
  }

  const server = createServer(async (req, res) => {
    const headers = {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Credentials': 'true',
      'Access-Control-Allow-Headers': 'authorization, content-type, idempotency-key',
      'Access-Control-Allow-Methods': 'GET, POST, PATCH',
    };
    if (state.down) {
      req.socket.destroy();
      return;
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204, headers).end();
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (state.delayMs) await new Promise((done) => setTimeout(done, state.delayMs));
    let status;
    let payload;
    try {
      const raw = Buffer.concat(chunks).toString();
      [status, payload] = route(
        req.method,
        new URL(req.url, 'http://localhost'),
        raw ? JSON.parse(raw) : {},
        req.headers,
      );
    } catch (error) {
      status = error.status ?? 500;
      payload = {
        error: {
          code: error.code ?? 'INTERNAL_SERVER_ERROR',
          message: error.message,
          correlationId: randomUUID(),
        },
      };
    }
    res
      .writeHead(status, { ...headers, 'Content-Type': 'application/json' })
      .end(JSON.stringify(payload));
  });
  return { server, state };
}

if (process.argv[1]?.endsWith('mock-api.mjs')) {
  createMockApi({ rich: !process.argv.includes('--sparse') }).server.listen(4000, () => {
    console.log(`Mock API on http://localhost:4000. Sign in as ${EMAILS.a} or ${EMAILS.analyst}.`);
    console.log(`The password for every mock user is: ${PASSWORD}`);
  });
}
