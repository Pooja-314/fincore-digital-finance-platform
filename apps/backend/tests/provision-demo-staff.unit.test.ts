import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { type PrismaClient } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { verifyPassword } from '../src/lib/crypto.js';
import {
  assertDemoUrl,
  DEMO_STAFF_EMAIL,
  describeFailure,
  parsePassword,
  provisionDemoStaff,
} from '../src/scripts/provision-demo-staff.js';

const PASSWORD = `Aa1!${randomBytes(16).toString('hex')}`;
const DEMO_IDENTITY = {
  database_name: 'fincore_demo',
  data_directory: '/var/lib/postgresql/data',
  marker: 'FinCore synthetic demonstration database; isolated fincore-local Compose project',
};
const url = (database: string): string =>
  `postgresql://user:unit_test_value@postgres:5432/${database}?schema=public`;

const queryRaw = vi.fn();
const findUser = vi.fn();
const createUser = vi.fn();
const createAudit = vi.fn();
// Anything else the script touched, such as an update or a wallet, would throw here.
const tx = {
  $queryRaw: queryRaw,
  authUser: { findUnique: findUser, create: createUser },
  auditEvent: { create: createAudit },
};
const prisma = {
  $transaction: (work: (client: unknown) => Promise<unknown>) => work(tx),
} as unknown as PrismaClient;

function messageFrom(action: () => unknown): string {
  try {
    action();
  } catch (error) {
    return describeFailure(error);
  }
  return '';
}

describe('demo staff provisioning without a database', () => {
  beforeEach(() => {
    queryRaw.mockReset().mockResolvedValue([DEMO_IDENTITY]);
    findUser.mockReset().mockResolvedValue(null);
    createUser.mockReset().mockResolvedValue({ id: 'staff-id' });
    createAudit.mockReset().mockResolvedValue({});
  });

  it('accepts only a URL for fincore_demo and never repeats the URL', () => {
    expect(
      messageFrom(() => {
        assertDemoUrl(url('fincore_demo'));
      }),
    ).toBe('');
    for (const bad of [
      undefined,
      '',
      'not a url',
      url('fincore_dev'),
      url('fincore_test'),
      url('FINCORE_DEMO'),
      url('fincore_demo2'),
      url('fincore_demo/fincore_dev'),
      url('fincore_demo').replace('postgresql:', 'mysql:'),
    ]) {
      const message = messageFrom(() => {
        assertDemoUrl(bad);
      });
      expect(message, bad).toContain('nothing was changed');
      expect(message).not.toContain('unit_test_value');
    }
  });

  it('accepts a piped password with a trailing line break', () => {
    for (const input of [PASSWORD, `${PASSWORD}\n`, `${PASSWORD}\r\n`, `\uFEFF${PASSWORD}\r\n`]) {
      expect(parsePassword(input) === PASSWORD).toBe(true);
    }
  });

  it.each([
    ['empty', ''],
    ['too short', 'Aa1!short'],
    ['too long', `Aa1!${'x'.repeat(125)}`],
    ['two lines', `${PASSWORD}\n${PASSWORD}\n`],
    ['a space', `${PASSWORD} `],
    ['no capital', PASSWORD.toLowerCase()],
    ['no symbol', PASSWORD.replace('!', '')],
  ])('refuses a password that is %s without repeating it', (_label, input) => {
    const message = messageFrom(() => parsePassword(input));
    expect(message).toContain('nothing was changed');
    if (input !== '') expect(message.includes(input)).toBe(false);
  });

  it.each([
    ['another database', [{ ...DEMO_IDENTITY, database_name: 'fincore_dev' }]],
    ['no marker', [{ ...DEMO_IDENTITY, marker: null }]],
    ['a different data directory', [{ ...DEMO_IDENTITY, data_directory: '/elsewhere' }]],
    ['no answer', []],
  ])('writes nothing when the live connection has %s', async (_label, rows) => {
    queryRaw.mockResolvedValue(rows);
    await expect(provisionDemoStaff(prisma, PASSWORD)).rejects.toThrow(/not the synthetic demo/);
    expect(createUser).not.toHaveBeenCalled();
    expect(createAudit).not.toHaveBeenCalled();
  });

  it('never changes a login that already exists', async () => {
    findUser.mockResolvedValue({ id: 'existing' });
    await expect(provisionDemoStaff(prisma, PASSWORD)).rejects.toThrow(/already exists/);
    expect(createUser).not.toHaveBeenCalled();
    expect(createAudit).not.toHaveBeenCalled();
  });

  it('creates one RISK_ANALYST with a working hash and one audit record', async () => {
    await provisionDemoStaff(prisma, PASSWORD);

    expect(createUser).toHaveBeenCalledTimes(1);
    const { data } = createUser.mock.calls[0]?.[0] as { data: Record<string, unknown> };
    expect(Object.keys(data).sort()).toEqual(['email', 'isActive', 'passwordHash', 'role']);
    expect(data).toMatchObject({ email: DEMO_STAFF_EMAIL, role: 'RISK_ANALYST', isActive: true });
    expect(await verifyPassword(PASSWORD, String(data.passwordHash))).toBe(true);
    expect(JSON.stringify(data).includes(PASSWORD)).toBe(false);

    expect(createAudit).toHaveBeenCalledTimes(1);
    const audit = JSON.stringify(createAudit.mock.calls);
    expect(audit).toContain('DEMO_STAFF_PROVISIONED');
    expect(audit.includes(PASSWORD) || audit.includes(String(data.passwordHash))).toBe(false);
  });

  it('fails when the audit record cannot be written', async () => {
    createAudit.mockRejectedValue(new Error('database unavailable'));
    await expect(provisionDemoStaff(prisma, PASSWORD)).rejects.toThrow();
  });

  it('does not show the text of unexpected errors', () => {
    const message = describeFailure(new TypeError(`failed for ${PASSWORD}`));
    expect(message.includes(PASSWORD)).toBe(false);
    expect(message).toContain('TypeError');
  });
});

describe('Postman staff folder', () => {
  const read = (name: string): Promise<string> =>
    readFile(new URL(`../../../docs/postman/${name}`, import.meta.url), 'utf8');

  it('logs in first and uses the token from that login', async () => {
    const collection = JSON.parse(await read('FinCore.postman_collection.json')) as {
      item: { name: string; item: { name: string; request: { auth: unknown } }[] }[];
      variable: { key: string; value: string }[];
    };
    const folder = collection.item.find(({ name }) => name.startsWith('6.'));
    expect(folder?.item.map(({ name }) => name)).toEqual([
      'Log in as staff',
      'Live reconciliation report',
      'Run reconciliation',
      'Reconciliation history',
      'Dead-lettered notifications',
    ]);
    for (const { request } of folder?.item.slice(1) ?? []) {
      expect(JSON.stringify(request.auth)).toContain('{{staffToken}}');
    }
    expect(collection.variable).toContainEqual({ key: 'staffToken', value: '' });

    const environment = JSON.parse(await read('FinCore.local.postman_environment.json')) as {
      values: { key: string; value: string }[];
    };
    const values = new Map(environment.values.map(({ key, value }) => [key, value]));
    expect(values.get('staffEmail')).toBe(DEMO_STAFF_EMAIL);
    expect(values.get('staffPassword') === '').toBe(true);
    // An environment value, even a blank one, would hide the token saved by the login.
    expect(values.has('staffToken')).toBe(false);
  });
});
