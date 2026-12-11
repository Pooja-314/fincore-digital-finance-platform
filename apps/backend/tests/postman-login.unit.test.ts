import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { hashPassword } from '../src/lib/crypto.js';
import { createUnitApp, UNIT_USER_ID } from './helpers/unit-app.js';

/**
 * Sends the Postman collection's own login requests to the real app, using the demo emails
 * from the environment file and throwaway passwords. No database is involved.
 */
interface Item {
  name: string;
  item?: Item[];
  request?: { body?: { raw?: string } };
}
interface LoginBody {
  data?: { user: { email: string }; tokens: { accessToken: string } };
  error?: { code: string; details?: { path: string }[] };
}

const readText = (path: string): Promise<string> =>
  readFile(new URL(`../../../${path}`, import.meta.url), 'utf8');
const collection = JSON.parse(await readText('docs/postman/FinCore.postman_collection.json')) as {
  item: Item[];
};
const environment = JSON.parse(
  await readText('docs/postman/FinCore.local.postman_environment.json'),
) as { values: { key: string; value: string; enabled: boolean; type: string }[] };
const provisioning = await readText('apps/backend/src/scripts/provision-demo.ts');

const template = new Map(environment.values.map(({ key, value }) => [key, value]));
const passwords = {
  A: `Aa1!#$%&*+-=?@_${randomBytes(12).toString('hex')}`,
  B: `Bb2!#$%&*+-=?@_${randomBytes(12).toString('hex')}`,
};
const hashes = new Map([
  [template.get('customerAEmail'), await hashPassword(passwords.A)],
  [template.get('customerBEmail'), await hashPassword(passwords.B)],
]);

const prisma = {
  authUser: {
    findUnique: ({ where }: { where: { email: string } }) => {
      const passwordHash = hashes.get(where.email);
      return Promise.resolve(
        passwordHash === undefined
          ? null
          : {
              id: UNIT_USER_ID,
              email: where.email,
              passwordHash,
              role: 'CUSTOMER',
              customerId: UNIT_USER_ID,
              isActive: true,
              createdAt: new Date(),
            },
      );
    },
  },
  auditEvent: { create: vi.fn().mockResolvedValue({}) },
  refreshSession: { create: vi.fn().mockResolvedValue({}) },
  $transaction: (work: (tx: unknown) => Promise<unknown>) => work(prisma),
};

function loginTemplate(customer: 'A' | 'B'): string {
  const flatten = (items: Item[]): Item[] =>
    items.flatMap((entry) => [entry, ...flatten(entry.item ?? [])]);
  const raw = flatten(collection.item).find(({ name }) => name === `Log in as Customer ${customer}`)
    ?.request?.body?.raw;
  if (raw === undefined) throw new Error(`No login request for Customer ${customer}`);
  return raw;
}

/** Like Postman, an unknown variable is sent as literal text. A fresh app avoids the rate limit. */
async function logIn(
  customer: 'A' | 'B',
  overrides: Record<string, string | undefined> = {},
): Promise<{ status: number; body: LoginBody }> {
  const values: Record<string, string | undefined> = {
    ...Object.fromEntries(template),
    customerAPassword: passwords.A,
    customerBPassword: passwords.B,
    ...overrides,
  };
  const body = loginTemplate(customer).replace(
    /\{\{(\w+)\}\}/g,
    (text, key: string) => values[key] ?? text,
  );
  const response = await request(createUnitApp(prisma))
    .post('/api/v1/auth/login')
    .set('Content-Type', 'application/json')
    .send(body);
  return { status: response.status, body: response.body as LoginBody };
}

describe('Postman customer logins', () => {
  it('keeps the demo emails in step with provisioning and leaves secrets blank', () => {
    for (const key of ['customerAEmail', 'customerBEmail']) {
      expect(provisioning).toContain(`email: '${template.get(key) ?? ''}'`);
    }
    expect(template.get('customerAEmail')).not.toBe(template.get('customerBEmail'));
    for (const { key, value, enabled, type } of environment.values) {
      expect(enabled, key).toBe(true);
      if (type === 'secret') expect(value === '', key).toBe(true);
    }
  });

  it('sends the same request for both customers apart from the variable names', () => {
    expect(loginTemplate('A').replaceAll('customerA', 'customerB')).toBe(loginTemplate('B'));
  });

  it.each(['A', 'B'] as const)('logs in Customer %s', async (customer) => {
    const { status, body } = await logIn(customer);
    expect(status).toBe(200);
    expect(body.data?.user.email).toBe(template.get(`customer${customer}Email`));
    expect(body.data?.tokens.accessToken).toBeTruthy();
  });

  describe.each(['A', 'B'] as const)('Customer %s with bad Postman values', (customer) => {
    const email = `customer${customer}Email`;
    const password = `customer${customer}Password`;

    it.each([
      ['blank email', { [email]: '' }, 'email'],
      ['missing email variable', { [email]: undefined }, 'email'],
      ['space after the email', { [email]: `${template.get(email) ?? ''} ` }, 'email'],
      ['blank password', { [password]: '' }, 'password'],
    ])('answers 400 and names the field: %s', async (_label, overrides, path) => {
      const { status, body } = await logIn(customer, overrides);
      expect(status).toBe(400);
      expect(body.error?.code).toBe('VALIDATION_ERROR');
      expect(body.error?.details?.map((detail) => detail.path)).toEqual([path]);
    });

    it('answers 400 when a value contains a line break', async () => {
      const { status, body } = await logIn(customer, { [email]: `${template.get(email) ?? ''}\n` });
      expect(status).toBe(400);
      expect(body.error?.code).toBe('INVALID_JSON');
    });

    it("answers 401, not 400, for the other customer's password", async () => {
      const { status } = await logIn(customer, {
        [password]: customer === 'A' ? passwords.B : passwords.A,
      });
      expect(status).toBe(401);
    });
  });
});
