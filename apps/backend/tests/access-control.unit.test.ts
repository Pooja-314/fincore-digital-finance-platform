import { type UserRole } from '@prisma/client';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createUnitApp, UNIT_USER_ID, unitBearer } from './helpers/unit-app.js';

const OWN_CUSTOMER = '22222222-2222-4222-8222-222222222222';
const OTHER_CUSTOMER = '33333333-3333-4333-8333-333333333333';
const RESOURCE_ID = '44444444-4444-4444-8444-444444444444';
const now = new Date('2026-12-10T00:00:00Z');

const findUser = vi.fn();
const list = vi.fn();
const count = vi.fn();
const findAccount = vi.fn();
const findPayment = vi.fn();
const findTransfer = vi.fn();
const aggregate = vi.fn();
const app = createUnitApp({
  authUser: { findUnique: findUser },
  financialAccount: {
    findMany: list,
    count,
    findUnique: findAccount,
    findUniqueOrThrow: findAccount,
  },
  ledgerJournal: { findMany: list, count },
  ledgerEntry: { findMany: list, count, aggregate },
  accountHold: { aggregate },
  payment: { findMany: list, count, findUnique: findPayment },
  transfer: { findUnique: findTransfer },
});

function signInAs(role: UserRole, customerId: string | null): void {
  findUser.mockResolvedValue({
    id: UNIT_USER_ID,
    email: 'unit@fincore.example',
    role,
    customerId,
    isActive: true,
  });
}

// The token always claims OWN_CUSTOMER: only the database record may decide access.
async function get(path: string): Promise<{ status: number; body: unknown }> {
  return request(app).get(path).set('Authorization', unitBearer('CUSTOMER', OWN_CUSTOMER));
}

function transferBetween(source: string | null, destination: string | null): unknown {
  return {
    id: RESOURCE_ID,
    referenceId: 'TRF-UNIT',
    sourceAccountId: RESOURCE_ID,
    destinationAccountId: RESOURCE_ID,
    amountMinor: 1250n,
    currencyCode: 'USD',
    status: 'COMPLETED',
    journalId: RESOURCE_ID,
    reversalJournalId: null,
    description: 'Unit transfer',
    correlationId: 'corr-unit',
    createdAt: now,
    sourceAccount: { customerId: source },
    destinationAccount: { customerId: destination },
  };
}

const LISTS = ['/api/v1/accounts', '/api/v1/transactions', '/api/v1/payments'];
const SINGLE_RESOURCES = [
  `/api/v1/accounts/${RESOURCE_ID}`,
  `/api/v1/accounts/${RESOURCE_ID}/ledger-entries`,
  `/api/v1/transactions?accountId=${RESOURCE_ID}`,
  `/api/v1/payments/${RESOURCE_ID}`,
  `/api/v1/transfers/${RESOURCE_ID}`,
];

describe('customer data access without a database', () => {
  beforeEach(() => {
    for (const mock of [findUser, list, count, findAccount, findPayment, findTransfer, aggregate]) {
      mock.mockReset();
    }
    list.mockResolvedValue([]);
    count.mockResolvedValue(0);
    aggregate.mockResolvedValue({ _sum: { amountMinor: null } });
  });

  describe('a customer login with no linked customer record', () => {
    beforeEach(() => {
      signInAs('CUSTOMER', null);
    });

    it.each([
      ...LISTS,
      `/api/v1/accounts?customerId=${OTHER_CUSTOMER}`,
      ...SINGLE_RESOURCES,
      '/api/v1/customers/me',
    ])('is denied %s and no records are read', async (path) => {
      // System accounts also have a null customer; null must never match null.
      findAccount.mockResolvedValue({ id: RESOURCE_ID, customerId: null });
      findPayment.mockResolvedValue({ id: RESOURCE_ID, account: { customerId: null } });
      findTransfer.mockResolvedValue(transferBetween(null, null));

      const response = await get(path);
      expect(response.status).toBe(403);
      expect(response.body).not.toHaveProperty('data');
      expect(list).not.toHaveBeenCalled();
      expect(count).not.toHaveBeenCalled();
    });
  });

  describe('a customer login with a linked customer record', () => {
    beforeEach(() => {
      signInAs('CUSTOMER', OWN_CUSTOMER);
    });

    it.each(LISTS)('only ever queries its own records for %s', async (path) => {
      expect((await get(path)).status).toBe(200);
      const query = JSON.stringify(list.mock.calls);
      expect(query).toContain(`"customerId":"${OWN_CUSTOMER}"`);
    });

    it.each(SINGLE_RESOURCES)("is denied another customer's %s", async (path) => {
      findAccount.mockResolvedValue({ id: RESOURCE_ID, customerId: OTHER_CUSTOMER });
      findPayment.mockResolvedValue({ id: RESOURCE_ID, account: { customerId: OTHER_CUSTOMER } });
      findTransfer.mockResolvedValue(transferBetween(OTHER_CUSTOMER, OTHER_CUSTOMER));
      expect((await get(path)).status).toBe(403);
      expect(list).not.toHaveBeenCalled();
    });

    it("cannot list another customer's accounts by ID", async () => {
      expect((await get(`/api/v1/accounts?customerId=${OTHER_CUSTOMER}`)).status).toBe(403);
      expect(list).not.toHaveBeenCalled();
    });

    it.each([
      ['sender', OWN_CUSTOMER, OTHER_CUSTOMER],
      ['recipient', OTHER_CUSTOMER, OWN_CUSTOMER],
    ])('can read a transfer as its %s', async (_party, source, destination) => {
      findTransfer.mockResolvedValue(transferBetween(source, destination));
      const response = await get(`/api/v1/transfers/${RESOURCE_ID}`);
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ data: { transfer: { amountMinor: '1250' } } });
      // Customer IDs are used for the check only and must not be returned.
      expect(JSON.stringify(response.body)).not.toContain(OTHER_CUSTOMER);
    });

    it('gets 404 for an unknown transfer and 400 for a malformed ID', async () => {
      findTransfer.mockResolvedValue(null);
      expect((await get(`/api/v1/transfers/${RESOURCE_ID}`)).status).toBe(404);
      expect((await get('/api/v1/transfers/not-a-uuid')).status).toBe(400);
    });
  });

  describe('staff logins, which have no customer record', () => {
    it.each(['SUPPORT', 'RISK_ANALYST', 'ADMIN'] as const)('still let %s read', async (role) => {
      signInAs(role, null);
      findTransfer.mockResolvedValue(transferBetween(OTHER_CUSTOMER, null));
      for (const path of [...LISTS, `/api/v1/transfers/${RESOURCE_ID}`]) {
        expect((await get(path)).status, path).toBe(200);
      }
    });
  });

  it('rejects every one of these routes without a token', async () => {
    for (const path of [...LISTS, ...SINGLE_RESOURCES]) {
      expect((await request(app).get(path)).status, path).toBe(401);
    }
  });
});
