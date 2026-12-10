import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createPrismaClient } from '../src/db/client.js';
import { getAccountBalances, postLedgerJournal } from '../src/db/ledger.js';
import { assertTestDatabase, requireTestDatabaseUrl } from './helpers/test-database.js';

const NON_EXISTENT_CUSTOMER_ID = '00000000-0000-4000-8000-000000000099';
const NON_EXISTENT_ACCOUNT_ID = '00000000-0000-4000-8000-000000000098';

requireTestDatabaseUrl();
const prisma = createPrismaClient();

async function resetTestData(): Promise<void> {
  await assertTestDatabase(prisma);
  // TRUNCATE resets tables cleanly in test isolation without triggering row-level immutability triggers.
  await prisma.$executeRawUnsafe(`
    TRUNCATE TABLE
      ai_document_chunks,
      ai_documents,
      audit_events,
      settlement_records,
      account_holds,
      ledger_entries,
      ledger_journals,
      idempotency_keys,
      financial_accounts,
      customers,
      currencies
    RESTART IDENTITY CASCADE;
  `);
}

async function seedBaseFixtures(): Promise<{
  customerAId: string;
  customerBId: string;
  walletAId: string;
  walletBId: string;
  treasuryUsdId: string;
  treasuryJpyId: string;
}> {
  await prisma.currency.createMany({
    data: [
      { code: 'USD', name: 'US Dollar', minorUnits: 2 },
      { code: 'JPY', name: 'Japanese Yen', minorUnits: 0 },
      { code: 'KWD', name: 'Kuwaiti Dinar', minorUnits: 3 },
    ],
  });

  const customerA = await prisma.customer.create({
    data: {
      externalReference: 'CUST-SYN-001',
      fullName: 'Alice Synthetic',
      email: 'alice.synthetic@fincore.example',
    },
  });

  const customerB = await prisma.customer.create({
    data: {
      externalReference: 'CUST-SYN-002',
      fullName: 'Bob Synthetic',
      email: 'bob.synthetic@fincore.example',
    },
  });

  const walletA = await prisma.financialAccount.create({
    data: {
      accountNumber: 'WAL-USD-0001',
      customerId: customerA.id,
      accountType: 'CUSTOMER_WALLET',
      normalBalance: 'CREDIT',
      currencyCode: 'USD',
    },
  });

  const walletB = await prisma.financialAccount.create({
    data: {
      accountNumber: 'WAL-USD-0002',
      customerId: customerB.id,
      accountType: 'CUSTOMER_WALLET',
      normalBalance: 'CREDIT',
      currencyCode: 'USD',
    },
  });

  const treasuryUsd = await prisma.financialAccount.create({
    data: {
      accountNumber: 'SYS-TREASURY-USD',
      accountType: 'SYSTEM_TREASURY',
      normalBalance: 'DEBIT',
      currencyCode: 'USD',
      allowNegativeBalance: true,
    },
  });

  const treasuryJpy = await prisma.financialAccount.create({
    data: {
      accountNumber: 'SYS-TREASURY-JPY',
      accountType: 'SYSTEM_TREASURY',
      normalBalance: 'DEBIT',
      currencyCode: 'JPY',
      allowNegativeBalance: true,
    },
  });

  return {
    customerAId: customerA.id,
    customerBId: customerB.id,
    walletAId: walletA.id,
    walletBId: walletB.id,
    treasuryUsdId: treasuryUsd.id,
    treasuryJpyId: treasuryJpy.id,
  };
}

describe('FinCore Milestone 1 — PostgreSQL Financial Schema & Double-Entry Ledger', () => {
  beforeAll(async () => {
    await prisma.$connect();
  });

  beforeEach(async () => {
    await resetTestData();
  });

  afterAll(async () => {
    await resetTestData();
    await prisma.$disconnect();
  });

  describe('1. Schema, relationships, and currency/amount constraints', () => {
    it('creates valid customers, multi-decimal currencies, and financial accounts', async () => {
      const fixtures = await seedBaseFixtures();

      const wallet = await prisma.financialAccount.findUniqueOrThrow({
        where: { id: fixtures.walletAId },
        include: { customer: true, currency: true },
      });

      expect(wallet.customer?.email).toBe('alice.synthetic@fincore.example');
      expect(wallet.currency.code).toBe('USD');
      expect(wallet.currency.minorUnits).toBe(2);

      const jpy = await prisma.currency.findUniqueOrThrow({ where: { code: 'JPY' } });
      const kwd = await prisma.currency.findUniqueOrThrow({ where: { code: 'KWD' } });
      expect(jpy.minorUnits).toBe(0);
      expect(kwd.minorUnits).toBe(3);
    });

    it('rejects invalid foreign-key references for customer and currency', async () => {
      await seedBaseFixtures();

      await expect(
        prisma.financialAccount.create({
          data: {
            accountNumber: 'WAL-BAD-CUST',
            customerId: NON_EXISTENT_CUSTOMER_ID,
            accountType: 'CUSTOMER_WALLET',
            normalBalance: 'CREDIT',
            currencyCode: 'USD',
          },
        }),
      ).rejects.toThrow();

      await expect(
        prisma.financialAccount.create({
          data: {
            accountNumber: 'WAL-BAD-CURR',
            accountType: 'SYSTEM_CLEARING',
            normalBalance: 'DEBIT',
            currencyCode: 'ZZZ',
          },
        }),
      ).rejects.toThrow();
    });

    it('enforces unique constraints on customer email, externalReference, and accountNumber', async () => {
      await seedBaseFixtures();

      await expect(
        prisma.customer.create({
          data: {
            externalReference: 'CUST-SYN-999',
            fullName: 'Duplicate Email',
            email: 'alice.synthetic@fincore.example',
          },
        }),
      ).rejects.toThrow();

      await expect(
        prisma.financialAccount.create({
          data: {
            accountNumber: 'WAL-USD-0001',
            accountType: 'SYSTEM_FEES',
            normalBalance: 'CREDIT',
            currencyCode: 'USD',
          },
        }),
      ).rejects.toThrow();
    });

    it('rejects invalid currency codes, minor units, and unowned customer wallets', async () => {
      await seedBaseFixtures();

      await expect(
        prisma.currency.create({
          data: { code: 'us1', name: 'Invalid Code', minorUnits: 2 },
        }),
      ).rejects.toThrow();

      await expect(
        prisma.currency.create({
          data: { code: 'EUR', name: 'Bad Precision', minorUnits: 9 },
        }),
      ).rejects.toThrow();

      await expect(
        prisma.financialAccount.create({
          data: {
            accountNumber: 'WAL-ORPHAN',
            accountType: 'CUSTOMER_WALLET',
            normalBalance: 'CREDIT',
            currencyCode: 'USD',
          },
        }),
      ).rejects.toThrow();
    });
  });

  describe('2. Double-entry ledger correctness and immutability', () => {
    it('posts a valid balanced journal atomically and computes exact minor-unit balances', async () => {
      const { treasuryUsdId, walletAId } = await seedBaseFixtures();

      const posted = await postLedgerJournal(prisma, {
        referenceId: 'JRN-DEP-0001',
        journalType: 'DEPOSIT',
        description: 'Synthetic funding deposit of $100.00',
        correlationId: 'corr-dep-0001',
        entries: [
          {
            accountId: treasuryUsdId,
            direction: 'DEBIT',
            amountMinor: 10000n,
            currencyCode: 'USD',
          },
          { accountId: walletAId, direction: 'CREDIT', amountMinor: 10000n, currencyCode: 'USD' },
        ],
      });

      expect(posted.entryCount).toBe(2);

      const walletBalance = await getAccountBalances(prisma, walletAId);
      const treasuryBalance = await getAccountBalances(prisma, treasuryUsdId);
      expect(walletBalance.ledgerBalanceMinor).toBe(10000n);
      expect(treasuryBalance.ledgerBalanceMinor).toBe(10000n);
    });

    it('rejects an unbalanced journal at COMMIT via deferred constraint trigger and rolls back completely', async () => {
      const { treasuryUsdId, walletAId } = await seedBaseFixtures();

      await expect(
        postLedgerJournal(prisma, {
          referenceId: 'JRN-UNBAL-0001',
          journalType: 'DEPOSIT',
          description: 'Unbalanced journal attempt',
          correlationId: 'corr-unbal-0001',
          entries: [
            {
              accountId: treasuryUsdId,
              direction: 'DEBIT',
              amountMinor: 10000n,
              currencyCode: 'USD',
            },
            {
              accountId: walletAId,
              direction: 'CREDIT',
              amountMinor: 9999n,
              currencyCode: 'USD',
            },
          ],
        }),
      ).rejects.toThrow(/Unbalanced posted journal/);

      const journalCount = await prisma.ledgerJournal.count({
        where: { referenceId: 'JRN-UNBAL-0001' },
      });
      const entryCount = await prisma.ledgerEntry.count();
      expect(journalCount).toBe(0);
      expect(entryCount).toBe(0);
    });

    it('rejects a posted journal with fewer than 2 entries', async () => {
      const { walletAId } = await seedBaseFixtures();

      await expect(
        postLedgerJournal(prisma, {
          referenceId: 'JRN-ONE-ENTRY',
          journalType: 'ADJUSTMENT',
          description: 'Single entry attempt',
          correlationId: 'corr-one-entry',
          entries: [
            { accountId: walletAId, direction: 'CREDIT', amountMinor: 500n, currencyCode: 'USD' },
          ],
        }),
      ).rejects.toThrow(/must contain at least 2 ledger entries/);
    });

    it('rejects non-positive amounts, invalid account references, and currency mismatches', async () => {
      const { treasuryUsdId, treasuryJpyId, walletAId } = await seedBaseFixtures();

      await expect(
        postLedgerJournal(prisma, {
          referenceId: 'JRN-ZERO-AMT',
          journalType: 'DEPOSIT',
          description: 'Zero amount attempt',
          correlationId: 'corr-zero',
          entries: [
            { accountId: treasuryUsdId, direction: 'DEBIT', amountMinor: 0n, currencyCode: 'USD' },
            { accountId: walletAId, direction: 'CREDIT', amountMinor: 0n, currencyCode: 'USD' },
          ],
        }),
      ).rejects.toThrow();

      await expect(
        postLedgerJournal(prisma, {
          referenceId: 'JRN-BAD-ACCT',
          journalType: 'DEPOSIT',
          description: 'Missing account FK',
          correlationId: 'corr-bad-acct',
          entries: [
            {
              accountId: NON_EXISTENT_ACCOUNT_ID,
              direction: 'DEBIT',
              amountMinor: 500n,
              currencyCode: 'USD',
            },
            { accountId: walletAId, direction: 'CREDIT', amountMinor: 500n, currencyCode: 'USD' },
          ],
        }),
      ).rejects.toThrow();

      await expect(
        postLedgerJournal(prisma, {
          referenceId: 'JRN-CURR-MISMATCH',
          journalType: 'TRANSFER',
          description: 'USD entry against JPY account',
          correlationId: 'corr-curr-mismatch',
          entries: [
            {
              accountId: treasuryJpyId,
              direction: 'DEBIT',
              amountMinor: 500n,
              currencyCode: 'USD',
            },
            { accountId: walletAId, direction: 'CREDIT', amountMinor: 500n, currencyCode: 'USD' },
          ],
        }),
      ).rejects.toThrow(/does not match account/);
    });

    it('forbids UPDATE and DELETE on posted ledger entries and posted journals', async () => {
      const { treasuryUsdId, walletAId } = await seedBaseFixtures();

      const { journalId } = await postLedgerJournal(prisma, {
        referenceId: 'JRN-IMMUT-0001',
        journalType: 'DEPOSIT',
        description: 'Immutable posted deposit',
        correlationId: 'corr-immut-0001',
        entries: [
          { accountId: treasuryUsdId, direction: 'DEBIT', amountMinor: 2500n, currencyCode: 'USD' },
          { accountId: walletAId, direction: 'CREDIT', amountMinor: 2500n, currencyCode: 'USD' },
        ],
      });

      const entry = await prisma.ledgerEntry.findFirstOrThrow({ where: { journalId } });

      await expect(
        prisma.ledgerEntry.update({
          where: { id: entry.id },
          data: { amountMinor: 9999n },
        }),
      ).rejects.toThrow(/immutable/);

      await expect(
        prisma.ledgerEntry.delete({
          where: { id: entry.id },
        }),
      ).rejects.toThrow(/immutable/);

      await expect(
        prisma.ledgerJournal.delete({
          where: { id: journalId },
        }),
      ).rejects.toThrow(/cannot be deleted/);
    });

    it('supports reversal journals without modifying original posted entries and prevents double reversal', async () => {
      const { treasuryUsdId, walletAId } = await seedBaseFixtures();

      const original = await postLedgerJournal(prisma, {
        referenceId: 'JRN-ORIG-0001',
        journalType: 'DEPOSIT',
        description: 'Original deposit',
        correlationId: 'corr-orig-0001',
        entries: [
          { accountId: treasuryUsdId, direction: 'DEBIT', amountMinor: 4000n, currencyCode: 'USD' },
          { accountId: walletAId, direction: 'CREDIT', amountMinor: 4000n, currencyCode: 'USD' },
        ],
      });

      const reversal = await postLedgerJournal(prisma, {
        referenceId: 'JRN-REV-0001',
        journalType: 'REVERSAL',
        description: 'Reversal of JRN-ORIG-0001',
        correlationId: 'corr-rev-0001',
        reversalOfJournalId: original.journalId,
        entries: [
          { accountId: walletAId, direction: 'DEBIT', amountMinor: 4000n, currencyCode: 'USD' },
          {
            accountId: treasuryUsdId,
            direction: 'CREDIT',
            amountMinor: 4000n,
            currencyCode: 'USD',
          },
        ],
      });

      expect(reversal.entryCount).toBe(2);

      const origJournal = await prisma.ledgerJournal.findUniqueOrThrow({
        where: { id: original.journalId },
        include: { entries: true },
      });
      expect(origJournal.status).toBe('REVERSED');
      expect(origJournal.entries).toHaveLength(2);

      const walletBalance = await getAccountBalances(prisma, walletAId);
      expect(walletBalance.ledgerBalanceMinor).toBe(0n);

      // Reversing the same journal a second time must fail via unique constraint on reversal_of_journal_id
      await expect(
        postLedgerJournal(prisma, {
          referenceId: 'JRN-REV-0002',
          journalType: 'REVERSAL',
          description: 'Duplicate reversal attempt',
          correlationId: 'corr-rev-0002',
          reversalOfJournalId: original.journalId,
          entries: [
            { accountId: walletAId, direction: 'DEBIT', amountMinor: 4000n, currencyCode: 'USD' },
            {
              accountId: treasuryUsdId,
              direction: 'CREDIT',
              amountMinor: 4000n,
              currencyCode: 'USD',
            },
          ],
        }),
      ).rejects.toThrow();
    });

    it('blocks direct SQL INSERT into an already-POSTED journal (even a balanced pair)', async () => {
      const { treasuryUsdId, walletAId } = await seedBaseFixtures();

      const { journalId } = await postLedgerJournal(prisma, {
        referenceId: 'JRN-DIRECT-SQL-INS',
        journalType: 'DEPOSIT',
        description: 'Posted journal protected against later inserts',
        correlationId: 'corr-direct-sql-ins',
        entries: [
          { accountId: treasuryUsdId, direction: 'DEBIT', amountMinor: 2000n, currencyCode: 'USD' },
          { accountId: walletAId, direction: 'CREDIT', amountMinor: 2000n, currencyCode: 'USD' },
        ],
      });

      // Even a balanced pair inserted via direct SQL into a POSTED journal must be rejected
      await expect(
        prisma.$transaction(async (tx) => {
          await tx.$executeRaw`
            INSERT INTO ledger_entries (id, journal_id, account_id, direction, amount_minor, currency_code, line_number)
            VALUES (
              '00000000-0000-4000-8000-000000000101'::uuid,
              ${journalId}::uuid,
              ${treasuryUsdId}::uuid,
              'DEBIT'::"EntryDirection",
              500,
              'USD',
              3
            ), (
              '00000000-0000-4000-8000-000000000102'::uuid,
              ${journalId}::uuid,
              ${walletAId}::uuid,
              'CREDIT'::"EntryDirection",
              500,
              'USD',
              4
            )
          `;
        }),
      ).rejects.toThrow(/while journal is DRAFT/);

      const count = await prisma.ledgerEntry.count({ where: { journalId } });
      expect(count).toBe(2);
    });

    it('blocks direct SQL UPDATE and DELETE on entries of POSTED and REVERSED journals', async () => {
      const { treasuryUsdId, walletAId } = await seedBaseFixtures();

      const posted = await postLedgerJournal(prisma, {
        referenceId: 'JRN-SQL-IMMUT-POSTED',
        journalType: 'DEPOSIT',
        description: 'Posted journal for direct SQL immutability check',
        correlationId: 'corr-sql-immut-1',
        entries: [
          { accountId: treasuryUsdId, direction: 'DEBIT', amountMinor: 3000n, currencyCode: 'USD' },
          { accountId: walletAId, direction: 'CREDIT', amountMinor: 3000n, currencyCode: 'USD' },
        ],
      });

      const postedEntry = await prisma.ledgerEntry.findFirstOrThrow({
        where: { journalId: posted.journalId },
      });

      await expect(
        prisma.$executeRaw`
          UPDATE ledger_entries SET amount_minor = 9999 WHERE id = ${postedEntry.id}::uuid
        `,
      ).rejects.toThrow(/immutable/);

      await expect(
        prisma.$executeRaw`
          DELETE FROM ledger_entries WHERE id = ${postedEntry.id}::uuid
        `,
      ).rejects.toThrow(/immutable/);

      // Reverse the journal so its status becomes REVERSED, then verify direct SQL still cannot mutate/delete
      await postLedgerJournal(prisma, {
        referenceId: 'JRN-SQL-IMMUT-REV',
        journalType: 'REVERSAL',
        description: 'Reverse journal to verify REVERSED immutability',
        correlationId: 'corr-sql-immut-2',
        reversalOfJournalId: posted.journalId,
        entries: [
          { accountId: walletAId, direction: 'DEBIT', amountMinor: 3000n, currencyCode: 'USD' },
          {
            accountId: treasuryUsdId,
            direction: 'CREDIT',
            amountMinor: 3000n,
            currencyCode: 'USD',
          },
        ],
      });

      await expect(
        prisma.$executeRaw`
          UPDATE ledger_entries SET amount_minor = 1 WHERE id = ${postedEntry.id}::uuid
        `,
      ).rejects.toThrow(/immutable/);

      await expect(
        prisma.$executeRaw`
          DELETE FROM ledger_entries WHERE id = ${postedEntry.id}::uuid
        `,
      ).rejects.toThrow(/immutable/);
    });

    it('balances multiple currencies independently within a single journal and rejects partial currency imbalance', async () => {
      const { customerAId, treasuryUsdId, treasuryJpyId, walletAId } = await seedBaseFixtures();

      const walletJpy = await prisma.financialAccount.create({
        data: {
          accountNumber: 'WAL-JPY-0001',
          customerId: customerAId,
          accountType: 'CUSTOMER_WALLET',
          normalBalance: 'CREDIT',
          currencyCode: 'JPY',
        },
      });

      // Valid multi-currency journal: USD (5000 == 5000) AND JPY (750000 == 750000)
      const validMulti = await postLedgerJournal(prisma, {
        referenceId: 'JRN-MULTI-CURR-OK',
        journalType: 'SETTLEMENT',
        description: 'Balanced USD + JPY multi-currency settlement journal',
        correlationId: 'corr-multi-ok',
        entries: [
          { accountId: treasuryUsdId, direction: 'DEBIT', amountMinor: 5000n, currencyCode: 'USD' },
          { accountId: walletAId, direction: 'CREDIT', amountMinor: 5000n, currencyCode: 'USD' },
          {
            accountId: treasuryJpyId,
            direction: 'DEBIT',
            amountMinor: 750000n,
            currencyCode: 'JPY',
          },
          {
            accountId: walletJpy.id,
            direction: 'CREDIT',
            amountMinor: 750000n,
            currencyCode: 'JPY',
          },
        ],
      });
      expect(validMulti.entryCount).toBe(4);

      const usdBalance = await getAccountBalances(prisma, walletAId);
      const jpyBalance = await getAccountBalances(prisma, walletJpy.id);
      expect(usdBalance.ledgerBalanceMinor).toBe(5000n);
      expect(jpyBalance.ledgerBalanceMinor).toBe(750000n);

      // Invalid multi-currency journal: USD balanced (1000 == 1000), JPY unbalanced (1000 <> 999)
      await expect(
        postLedgerJournal(prisma, {
          referenceId: 'JRN-MULTI-CURR-BAD',
          journalType: 'SETTLEMENT',
          description: 'USD balanced but JPY unbalanced',
          correlationId: 'corr-multi-bad',
          entries: [
            {
              accountId: treasuryUsdId,
              direction: 'DEBIT',
              amountMinor: 1000n,
              currencyCode: 'USD',
            },
            { accountId: walletAId, direction: 'CREDIT', amountMinor: 1000n, currencyCode: 'USD' },
            {
              accountId: treasuryJpyId,
              direction: 'DEBIT',
              amountMinor: 1000n,
              currencyCode: 'JPY',
            },
            {
              accountId: walletJpy.id,
              direction: 'CREDIT',
              amountMinor: 999n,
              currencyCode: 'JPY',
            },
          ],
        }),
      ).rejects.toThrow(/Unbalanced posted journal/);

      // Failed multi-currency journal must not alter existing balances
      expect((await getAccountBalances(prisma, walletAId)).ledgerBalanceMinor).toBe(5000n);
      expect((await getAccountBalances(prisma, walletJpy.id)).ledgerBalanceMinor).toBe(750000n);
    });

    it('rejects updating a DRAFT entry to use an account with a different currency', async () => {
      const { treasuryUsdId, treasuryJpyId } = await seedBaseFixtures();

      const draftJournal = await prisma.ledgerJournal.create({
        data: {
          referenceId: 'JRN-DRAFT-UPD-CURR',
          journalType: 'ADJUSTMENT',
          status: 'DRAFT',
          description: 'Draft journal for UPDATE currency test',
          correlationId: 'corr-draft-upd-curr',
        },
      });

      const entry = await prisma.ledgerEntry.create({
        data: {
          journalId: draftJournal.id,
          accountId: treasuryUsdId,
          direction: 'DEBIT',
          amountMinor: 1000n,
          currencyCode: 'USD',
          lineNumber: 1,
        },
      });

      await expect(
        prisma.ledgerEntry.update({
          where: { id: entry.id },
          data: { accountId: treasuryJpyId },
        }),
      ).rejects.toThrow(/does not match account/);
    });

    it('rejects updating a DRAFT entry to reference a CLOSED account', async () => {
      const { customerAId, treasuryUsdId } = await seedBaseFixtures();

      const closedAccount = await prisma.financialAccount.create({
        data: {
          accountNumber: 'WAL-USD-CLOSED',
          customerId: customerAId,
          accountType: 'CUSTOMER_WALLET',
          normalBalance: 'CREDIT',
          currencyCode: 'USD',
          status: 'CLOSED',
        },
      });

      const draftJournal = await prisma.ledgerJournal.create({
        data: {
          referenceId: 'JRN-DRAFT-UPD-CLOSED',
          journalType: 'ADJUSTMENT',
          status: 'DRAFT',
          description: 'Draft journal for UPDATE CLOSED account test',
          correlationId: 'corr-draft-upd-closed',
        },
      });

      const entry = await prisma.ledgerEntry.create({
        data: {
          journalId: draftJournal.id,
          accountId: treasuryUsdId,
          direction: 'DEBIT',
          amountMinor: 1000n,
          currencyCode: 'USD',
          lineNumber: 1,
        },
      });

      await expect(
        prisma.ledgerEntry.update({
          where: { id: entry.id },
          data: { accountId: closedAccount.id },
        }),
      ).rejects.toThrow(/CLOSED account/);
    });

    it('rejects updating a DRAFT entry to reference a non-DRAFT (POSTED or VOIDED) journal', async () => {
      const { treasuryUsdId, walletAId } = await seedBaseFixtures();

      const posted = await postLedgerJournal(prisma, {
        referenceId: 'JRN-TARGET-POSTED',
        journalType: 'DEPOSIT',
        description: 'Posted destination journal',
        correlationId: 'corr-target-posted',
        entries: [
          { accountId: treasuryUsdId, direction: 'DEBIT', amountMinor: 1000n, currencyCode: 'USD' },
          { accountId: walletAId, direction: 'CREDIT', amountMinor: 1000n, currencyCode: 'USD' },
        ],
      });

      const voidedJournal = await prisma.ledgerJournal.create({
        data: {
          referenceId: 'JRN-TARGET-VOIDED',
          journalType: 'ADJUSTMENT',
          status: 'VOIDED',
          description: 'Voided destination journal',
          correlationId: 'corr-target-voided',
        },
      });

      const draftJournal = await prisma.ledgerJournal.create({
        data: {
          referenceId: 'JRN-SOURCE-DRAFT',
          journalType: 'ADJUSTMENT',
          status: 'DRAFT',
          description: 'Draft source journal',
          correlationId: 'corr-source-draft',
        },
      });

      const entry = await prisma.ledgerEntry.create({
        data: {
          journalId: draftJournal.id,
          accountId: treasuryUsdId,
          direction: 'DEBIT',
          amountMinor: 1000n,
          currencyCode: 'USD',
          lineNumber: 1,
        },
      });

      // Moving DRAFT entry into POSTED journal must be rejected
      await expect(
        prisma.ledgerEntry.update({
          where: { id: entry.id },
          data: { journalId: posted.journalId, lineNumber: 99 },
        }),
      ).rejects.toThrow(/while journal is DRAFT/);

      // Moving DRAFT entry into VOIDED journal must be rejected
      await expect(
        prisma.ledgerEntry.update({
          where: { id: entry.id },
          data: { journalId: voidedJournal.id },
        }),
      ).rejects.toThrow(/while journal is DRAFT/);
    });

    it('rejects changing an account currency after ledger activity (both Prisma and direct SQL)', async () => {
      const { treasuryUsdId, walletAId } = await seedBaseFixtures();

      await postLedgerJournal(prisma, {
        referenceId: 'JRN-LOCK-CURR',
        journalType: 'DEPOSIT',
        description: 'Record ledger activity on walletA',
        correlationId: 'corr-lock-curr',
        entries: [
          { accountId: treasuryUsdId, direction: 'DEBIT', amountMinor: 1000n, currencyCode: 'USD' },
          { accountId: walletAId, direction: 'CREDIT', amountMinor: 1000n, currencyCode: 'USD' },
        ],
      });

      await expect(
        prisma.financialAccount.update({
          where: { id: walletAId },
          data: { currencyCode: 'JPY' },
        }),
      ).rejects.toThrow(/Cannot change currency of account/);

      await expect(
        prisma.$executeRaw`
          UPDATE financial_accounts SET currency_code = 'JPY' WHERE id = ${walletAId}::uuid
        `,
      ).rejects.toThrow(/Cannot change currency of account/);
    });

    it('allows changing an account currency before any ledger activity exists', async () => {
      const { walletBId } = await seedBaseFixtures();

      const updated = await prisma.financialAccount.update({
        where: { id: walletBId },
        data: { currencyCode: 'JPY' },
      });

      expect(updated.currencyCode).toBe('JPY');
    });

    it('rejects directly changing a POSTED journal to REVERSED without a POSTED reversal journal', async () => {
      const { treasuryUsdId, walletAId } = await seedBaseFixtures();

      const posted = await postLedgerJournal(prisma, {
        referenceId: 'JRN-DIRECT-REV-GUARD',
        journalType: 'DEPOSIT',
        description: 'Posted journal guarded against unbacked REVERSED transition',
        correlationId: 'corr-direct-rev-guard',
        entries: [
          { accountId: treasuryUsdId, direction: 'DEBIT', amountMinor: 2500n, currencyCode: 'USD' },
          { accountId: walletAId, direction: 'CREDIT', amountMinor: 2500n, currencyCode: 'USD' },
        ],
      });

      // Direct Prisma UPDATE without any reversal journal must be rejected
      await expect(
        prisma.ledgerJournal.update({
          where: { id: posted.journalId },
          data: { status: 'REVERSED' },
        }),
      ).rejects.toThrow(/without an existing POSTED reversal journal/);

      // Even with a DRAFT (unposted) reversal journal, direct SQL UPDATE to REVERSED must be rejected
      await prisma.ledgerJournal.create({
        data: {
          referenceId: 'JRN-DRAFT-REV-ONLY',
          journalType: 'REVERSAL',
          status: 'DRAFT',
          description: 'Unposted draft reversal',
          correlationId: 'corr-draft-rev-only',
          reversalOfJournalId: posted.journalId,
        },
      });

      await expect(
        prisma.$executeRaw`
          UPDATE ledger_journals SET status = 'REVERSED'::"JournalStatus" WHERE id = ${posted.journalId}::uuid
        `,
      ).rejects.toThrow(/without an existing POSTED reversal journal/);
    });

    it('rejects posting a reversal journal against an invalid original journal (DRAFT, VOIDED, or REVERSED) and rolls back completely', async () => {
      const { treasuryUsdId, walletAId } = await seedBaseFixtures();

      const draftOriginal = await prisma.ledgerJournal.create({
        data: {
          referenceId: 'JRN-ORIG-DRAFT',
          journalType: 'DEPOSIT',
          status: 'DRAFT',
          description: 'Unposted draft journal',
          correlationId: 'corr-orig-draft',
        },
      });

      const voidedOriginal = await prisma.ledgerJournal.create({
        data: {
          referenceId: 'JRN-ORIG-VOIDED',
          journalType: 'DEPOSIT',
          status: 'VOIDED',
          description: 'Voided journal',
          correlationId: 'corr-orig-voided',
        },
      });

      // Reversing a DRAFT journal must fail and roll back completely
      await expect(
        postLedgerJournal(prisma, {
          referenceId: 'JRN-REV-OF-DRAFT',
          journalType: 'REVERSAL',
          description: 'Invalid reversal of DRAFT journal',
          correlationId: 'corr-rev-of-draft',
          reversalOfJournalId: draftOriginal.id,
          entries: [
            { accountId: walletAId, direction: 'DEBIT', amountMinor: 1000n, currencyCode: 'USD' },
            {
              accountId: treasuryUsdId,
              direction: 'CREDIT',
              amountMinor: 1000n,
              currencyCode: 'USD',
            },
          ],
        }),
      ).rejects.toThrow(/expected POSTED/);

      expect(await prisma.ledgerJournal.count({ where: { referenceId: 'JRN-REV-OF-DRAFT' } })).toBe(
        0,
      );
      expect(await prisma.ledgerEntry.count()).toBe(0);

      // Reversing a VOIDED journal must fail and roll back completely
      await expect(
        postLedgerJournal(prisma, {
          referenceId: 'JRN-REV-OF-VOIDED',
          journalType: 'REVERSAL',
          description: 'Invalid reversal of VOIDED journal',
          correlationId: 'corr-rev-of-voided',
          reversalOfJournalId: voidedOriginal.id,
          entries: [
            { accountId: walletAId, direction: 'DEBIT', amountMinor: 1000n, currencyCode: 'USD' },
            {
              accountId: treasuryUsdId,
              direction: 'CREDIT',
              amountMinor: 1000n,
              currencyCode: 'USD',
            },
          ],
        }),
      ).rejects.toThrow(/expected POSTED/);

      expect(
        await prisma.ledgerJournal.count({ where: { referenceId: 'JRN-REV-OF-VOIDED' } }),
      ).toBe(0);
      expect(await prisma.ledgerEntry.count()).toBe(0);
    });
  });

  describe('3. Concurrency, idempotency, and atomic rollback', () => {
    it('enforces unique idempotency keys and prevents duplicate transaction references', async () => {
      const { treasuryUsdId, walletAId } = await seedBaseFixtures();
      const requestHash = 'a'.repeat(64);
      const expiresAt = new Date(Date.now() + 3600_000);

      const idem = await prisma.idempotencyKey.create({
        data: {
          scope: 'POST:/api/v1/transfers',
          key: 'idem-key-001',
          requestHash,
          status: 'COMPLETED',
          responseStatusCode: 201,
          expiresAt,
        },
      });

      await expect(
        prisma.idempotencyKey.create({
          data: {
            scope: 'POST:/api/v1/transfers',
            key: 'idem-key-001',
            requestHash,
            status: 'IN_PROGRESS',
            expiresAt,
          },
        }),
      ).rejects.toThrow();

      await postLedgerJournal(prisma, {
        referenceId: 'JRN-DUP-REF',
        idempotencyKeyId: idem.id,
        journalType: 'DEPOSIT',
        description: 'First posting',
        correlationId: 'corr-dup-1',
        entries: [
          { accountId: treasuryUsdId, direction: 'DEBIT', amountMinor: 1000n, currencyCode: 'USD' },
          { accountId: walletAId, direction: 'CREDIT', amountMinor: 1000n, currencyCode: 'USD' },
        ],
      });

      await expect(
        postLedgerJournal(prisma, {
          referenceId: 'JRN-DUP-REF',
          journalType: 'DEPOSIT',
          description: 'Duplicate reference posting',
          correlationId: 'corr-dup-2',
          entries: [
            {
              accountId: treasuryUsdId,
              direction: 'DEBIT',
              amountMinor: 1000n,
              currencyCode: 'USD',
            },
            { accountId: walletAId, direction: 'CREDIT', amountMinor: 1000n, currencyCode: 'USD' },
          ],
        }),
      ).rejects.toThrow();
    });

    it('preserves double-entry balance invariant under concurrent parallel journal postings', async () => {
      const { treasuryUsdId, walletAId } = await seedBaseFixtures();
      const batchSize = 10;
      const amountEach = 1500n;

      await Promise.all(
        Array.from({ length: batchSize }, (_, i) =>
          postLedgerJournal(prisma, {
            referenceId: `JRN-CONC-${String(i + 1)}`,
            journalType: 'DEPOSIT',
            description: `Concurrent deposit ${String(i + 1)}`,
            correlationId: `corr-conc-${String(i + 1)}`,
            entries: [
              {
                accountId: treasuryUsdId,
                direction: 'DEBIT',
                amountMinor: amountEach,
                currencyCode: 'USD',
              },
              {
                accountId: walletAId,
                direction: 'CREDIT',
                amountMinor: amountEach,
                currencyCode: 'USD',
              },
            ],
          }),
        ),
      );

      const walletBalance = await getAccountBalances(prisma, walletAId);
      expect(walletBalance.ledgerBalanceMinor).toBe(BigInt(batchSize) * amountEach);

      const unbalancedJournals = await prisma.$queryRaw<{ journal_id: string }[]>`
        SELECT journal_id
        FROM ledger_entries
        GROUP BY journal_id, currency_code
        HAVING SUM(CASE WHEN direction = 'DEBIT' THEN amount_minor ELSE 0 END)
            <> SUM(CASE WHEN direction = 'CREDIT' THEN amount_minor ELSE 0 END);
      `;
      expect(unbalancedJournals).toHaveLength(0);
    });

    it('rolls back entire transaction atomically when any step fails', async () => {
      const { treasuryUsdId, walletAId } = await seedBaseFixtures();

      await expect(
        prisma.$transaction(async (tx) => {
          const idem = await tx.idempotencyKey.create({
            data: {
              scope: 'POST:/api/v1/deposits',
              key: 'idem-rollback-001',
              requestHash: 'b'.repeat(64),
              status: 'IN_PROGRESS',
              expiresAt: new Date(Date.now() + 3600_000),
            },
          });

          const journal = await tx.ledgerJournal.create({
            data: {
              referenceId: 'JRN-ROLLBACK-001',
              idempotencyKeyId: idem.id,
              journalType: 'DEPOSIT',
              status: 'DRAFT',
              description: 'Will fail balance check when transitioned to POSTED at COMMIT',
              correlationId: 'corr-rollback-001',
            },
          });

          await tx.ledgerEntry.createMany({
            data: [
              {
                journalId: journal.id,
                accountId: treasuryUsdId,
                direction: 'DEBIT',
                amountMinor: 5000n,
                currencyCode: 'USD',
                lineNumber: 1,
              },
              {
                journalId: journal.id,
                accountId: walletAId,
                direction: 'CREDIT',
                amountMinor: 4500n,
                currencyCode: 'USD',
                lineNumber: 2,
              },
            ],
          });

          await tx.ledgerJournal.update({
            where: { id: journal.id },
            data: { status: 'POSTED', postedAt: new Date() },
          });
        }),
      ).rejects.toThrow(/Unbalanced posted journal/);

      expect(await prisma.idempotencyKey.count()).toBe(0);
      expect(await prisma.ledgerJournal.count()).toBe(0);
      expect(await prisma.ledgerEntry.count()).toBe(0);
    });
  });

  describe('4. Holds and settlements lifecycle', () => {
    it('reduces available balance without mutating ledger balance, and enforces hold state transitions', async () => {
      const { treasuryUsdId, walletAId } = await seedBaseFixtures();

      await postLedgerJournal(prisma, {
        referenceId: 'JRN-FUND-HOLD',
        journalType: 'DEPOSIT',
        description: 'Fund wallet for hold test',
        correlationId: 'corr-fund-hold',
        entries: [
          {
            accountId: treasuryUsdId,
            direction: 'DEBIT',
            amountMinor: 10000n,
            currencyCode: 'USD',
          },
          { accountId: walletAId, direction: 'CREDIT', amountMinor: 10000n, currencyCode: 'USD' },
        ],
      });

      const hold = await prisma.accountHold.create({
        data: {
          accountId: walletAId,
          referenceId: 'HOLD-0001',
          amountMinor: 3000n,
          currencyCode: 'USD',
          status: 'ACTIVE',
          reason: 'Pending card authorization',
        },
      });

      const duringHold = await getAccountBalances(prisma, walletAId);
      expect(duringHold.ledgerBalanceMinor).toBe(10000n);
      expect(duringHold.activeHoldsMinor).toBe(3000n);
      expect(duringHold.availableBalanceMinor).toBe(7000n);

      await prisma.accountHold.update({
        where: { id: hold.id },
        data: { status: 'RELEASED', releasedAt: new Date() },
      });

      const afterRelease = await getAccountBalances(prisma, walletAId);
      expect(afterRelease.availableBalanceMinor).toBe(10000n);

      // Terminal state transition RELEASED -> ACTIVE must be rejected
      await expect(
        prisma.accountHold.update({
          where: { id: hold.id },
          data: { status: 'ACTIVE' },
        }),
      ).rejects.toThrow(/Invalid hold state transition/);
    });

    it('validates settlement references and enforces settlement state machine', async () => {
      const { treasuryUsdId, walletAId } = await seedBaseFixtures();

      const { journalId } = await postLedgerJournal(prisma, {
        referenceId: 'JRN-SETTLE-0001',
        journalType: 'SETTLEMENT',
        description: 'Sandbox settlement journal',
        correlationId: 'corr-settle-0001',
        entries: [
          { accountId: treasuryUsdId, direction: 'DEBIT', amountMinor: 5000n, currencyCode: 'USD' },
          { accountId: walletAId, direction: 'CREDIT', amountMinor: 5000n, currencyCode: 'USD' },
        ],
      });

      const settlement = await prisma.settlementRecord.create({
        data: {
          settlementReference: 'SET-0001',
          providerName: 'sandbox_ach',
          externalReference: 'ACH-EXT-001',
          journalId,
          accountId: walletAId,
          amountMinor: 5000n,
          currencyCode: 'USD',
          status: 'PENDING',
        },
      });

      // Invalid transition: PENDING -> SETTLED skipping SUBMITTED
      await expect(
        prisma.settlementRecord.update({
          where: { id: settlement.id },
          data: { status: 'SETTLED', settledAt: new Date() },
        }),
      ).rejects.toThrow(/Invalid settlement transition/);

      // Valid path: PENDING -> SUBMITTED -> SETTLED
      await prisma.settlementRecord.update({
        where: { id: settlement.id },
        data: { status: 'SUBMITTED', submittedAt: new Date() },
      });

      const settled = await prisma.settlementRecord.update({
        where: { id: settlement.id },
        data: { status: 'SETTLED', settledAt: new Date() },
      });
      expect(settled.status).toBe('SETTLED');

      // Duplicate provider externalReference must be rejected
      await expect(
        prisma.settlementRecord.create({
          data: {
            settlementReference: 'SET-0002',
            providerName: 'sandbox_ach',
            externalReference: 'ACH-EXT-001',
            accountId: walletAId,
            amountMinor: 5000n,
            currencyCode: 'USD',
            status: 'PENDING',
          },
        }),
      ).rejects.toThrow();
    });

    it('rejects account currency change when an active or RELEASED account hold exists', async () => {
      const { walletBId } = await seedBaseFixtures();

      const hold = await prisma.accountHold.create({
        data: {
          accountId: walletBId,
          referenceId: 'HOLD-CURR-LOCK-001',
          amountMinor: 1500n,
          currencyCode: 'USD',
          status: 'ACTIVE',
          reason: 'Verify currency lock on active hold',
        },
      });

      await expect(
        prisma.financialAccount.update({
          where: { id: walletBId },
          data: { currencyCode: 'JPY' },
        }),
      ).rejects.toThrow(/account holds exist/);

      await prisma.accountHold.update({
        where: { id: hold.id },
        data: { status: 'RELEASED', releasedAt: new Date() },
      });

      // Historical RELEASED hold must still prevent currency mutation (both Prisma and direct SQL)
      await expect(
        prisma.financialAccount.update({
          where: { id: walletBId },
          data: { currencyCode: 'JPY' },
        }),
      ).rejects.toThrow(/account holds exist/);

      await expect(
        prisma.$executeRaw`
          UPDATE financial_accounts SET currency_code = 'JPY' WHERE id = ${walletBId}::uuid
        `,
      ).rejects.toThrow(/account holds exist/);
    });

    it('rejects account currency change when a PENDING or FAILED settlement record exists', async () => {
      const { walletBId } = await seedBaseFixtures();

      const settlement = await prisma.settlementRecord.create({
        data: {
          settlementReference: 'SET-CURR-LOCK-001',
          providerName: 'sandbox_ach',
          externalReference: 'ACH-LOCK-001',
          accountId: walletBId,
          amountMinor: 2000n,
          currencyCode: 'USD',
          status: 'PENDING',
        },
      });

      await expect(
        prisma.financialAccount.update({
          where: { id: walletBId },
          data: { currencyCode: 'JPY' },
        }),
      ).rejects.toThrow(/settlement records exist/);

      await prisma.settlementRecord.update({
        where: { id: settlement.id },
        data: { status: 'FAILED', failedAt: new Date(), failureReason: 'Simulated sandbox reject' },
      });

      // Historical FAILED settlement must still prevent currency mutation (both Prisma and direct SQL)
      await expect(
        prisma.financialAccount.update({
          where: { id: walletBId },
          data: { currencyCode: 'JPY' },
        }),
      ).rejects.toThrow(/settlement records exist/);

      await expect(
        prisma.$executeRaw`
          UPDATE financial_accounts SET currency_code = 'JPY' WHERE id = ${walletBId}::uuid
        `,
      ).rejects.toThrow(/settlement records exist/);
    });

    it('rejects hold creation with mismatched account currency', async () => {
      const { walletAId } = await seedBaseFixtures();

      await expect(
        prisma.accountHold.create({
          data: {
            accountId: walletAId,
            referenceId: 'HOLD-BAD-CURR-001',
            amountMinor: 1000n,
            currencyCode: 'JPY',
            status: 'ACTIVE',
            reason: 'JPY hold against USD account',
          },
        }),
      ).rejects.toThrow(/does not match account/);
    });

    it('rejects settlement creation with mismatched account currency', async () => {
      const { walletAId } = await seedBaseFixtures();

      await expect(
        prisma.settlementRecord.create({
          data: {
            settlementReference: 'SET-BAD-CURR-001',
            providerName: 'sandbox_ach',
            externalReference: 'ACH-BAD-CURR-001',
            accountId: walletAId,
            amountMinor: 1000n,
            currencyCode: 'JPY',
            status: 'PENDING',
          },
        }),
      ).rejects.toThrow(/does not match account/);
    });

    it('serializes concurrent account currency update against hold creation via FOR SHARE row locking', async () => {
      const { walletBId } = await seedBaseFixtures();

      let signalHoldInserted!: () => void;
      const holdInserted = new Promise<void>((resolve) => {
        signalHoldInserted = resolve;
      });

      const txHold = prisma.$transaction(async (tx) => {
        await tx.accountHold.create({
          data: {
            accountId: walletBId,
            referenceId: 'HOLD-RACE-001',
            amountMinor: 500n,
            currencyCode: 'USD',
            status: 'ACTIVE',
            reason: 'Concurrent race test hold',
          },
        });
        // Hold FOR SHARE lock on financial_accounts.id while concurrent currency UPDATE attempts to run
        signalHoldInserted();
        await tx.$executeRaw`SELECT pg_sleep(0.2)`;
      });

      const txCurrencyUpdate = (async () => {
        await holdInserted;
        await prisma.financialAccount.update({
          where: { id: walletBId },
          data: { currencyCode: 'JPY' },
        });
      })();

      const [holdResult, updateResult] = await Promise.allSettled([txHold, txCurrencyUpdate]);

      expect(holdResult.status).toBe('fulfilled');
      expect(updateResult.status).toBe('rejected');
      if (updateResult.status === 'rejected') {
        expect(String(updateResult.reason)).toMatch(/account holds exist/);
      }

      const finalAccount = await prisma.financialAccount.findUniqueOrThrow({
        where: { id: walletBId },
      });
      expect(finalAccount.currencyCode).toBe('USD');
      expect(await prisma.accountHold.count({ where: { accountId: walletBId } })).toBe(1);
    });
  });

  describe('5. Audit trail immutability', () => {
    it('records financial audit events with actor & correlation metadata and blocks mutation/deletion', async () => {
      const { walletAId, customerAId } = await seedBaseFixtures();

      const event = await prisma.auditEvent.create({
        data: {
          actorId: customerAId,
          actorType: 'CUSTOMER',
          action: 'ACCOUNT_HOLD_CREATED',
          resourceType: 'FINANCIAL_ACCOUNT',
          resourceId: walletAId,
          correlationId: 'corr-audit-0001',
          metadata: { amountMinor: '3000', currencyCode: 'USD' },
        },
      });

      expect(event.correlationId).toBe('corr-audit-0001');
      expect(event.actorId).toBe(customerAId);

      await expect(
        prisma.auditEvent.update({
          where: { id: event.id },
          data: { action: 'TAMPERED_ACTION' },
        }),
      ).rejects.toThrow(/append-only/);

      await expect(
        prisma.auditEvent.delete({
          where: { id: event.id },
        }),
      ).rejects.toThrow(/append-only/);
    });
  });

  describe('6. AI-ready data model & authorization boundaries (Assessment 03 AI extension)', () => {
    it('enforces access-scope ownership constraints and tenant-isolated chunk retrieval', async () => {
      const { customerAId, customerBId } = await seedBaseFixtures();

      // CUSTOMER_PRIVATE without ownerCustomerId must be rejected by DB CHECK constraint
      await expect(
        prisma.aiDocument.create({
          data: {
            sourceType: 'LEDGER_SUMMARY',
            sourceReference: 'summary-orphan',
            title: 'Orphan Private Summary',
            contentVersion: 1,
            contentHash: 'c'.repeat(64),
            accessScope: 'CUSTOMER_PRIVATE',
            allowedRoles: ['CUSTOMER'],
          },
        }),
      ).rejects.toThrow();

      const publicDoc = await prisma.aiDocument.create({
        data: {
          sourceType: 'POLICY_DOC',
          sourceReference: 'policy-fee-schedule',
          title: 'FinCore Synthetic Fee Policy',
          contentVersion: 1,
          contentHash: 'd'.repeat(64),
          accessScope: 'PUBLIC_POLICY',
          allowedRoles: ['CUSTOMER', 'SUPPORT', 'ADMIN'],
          reindexStatus: 'INDEXED',
          lastIndexedAt: new Date(),
          chunks: {
            create: {
              chunkIndex: 0,
              contentText: 'Standard domestic wallet transfers carry zero fee in sandbox mode.',
              tokenCount: 12,
              contentHash: 'e'.repeat(64),
              embeddingModel: 'mock-embedding-v1',
              embeddingVersion: '1.0.0',
              embeddingDimensions: 3,
              embeddingVector: [0.1, 0.2, 0.3],
            },
          },
        },
      });

      await prisma.aiDocument.create({
        data: {
          sourceType: 'LEDGER_SUMMARY',
          sourceReference: `summary-${customerAId}`,
          title: 'Alice Monthly Synthetic Summary',
          contentVersion: 1,
          contentHash: 'f'.repeat(64),
          accessScope: 'CUSTOMER_PRIVATE',
          ownerCustomerId: customerAId,
          allowedRoles: ['CUSTOMER'],
          reindexStatus: 'INDEXED',
          lastIndexedAt: new Date(),
          chunks: {
            create: {
              chunkIndex: 0,
              contentText: 'Alice synthetic account summary for 2026-12.',
              tokenCount: 8,
              contentHash: '1'.repeat(64),
              embeddingModel: 'mock-embedding-v1',
              embeddingVersion: '1.0.0',
              embeddingDimensions: 3,
              embeddingVector: [0.4, 0.5, 0.6],
            },
          },
        },
      });

      // Authorized retrieval query scoped to Customer B with role CUSTOMER:
      // Must return ONLY PUBLIC_POLICY chunks and NEVER Customer A's private chunks.
      const customerBAuthorizedChunks = await prisma.aiDocumentChunk.findMany({
        where: {
          document: {
            allowedRoles: { has: 'CUSTOMER' },
            OR: [
              { accessScope: 'PUBLIC_POLICY' },
              { accessScope: 'CUSTOMER_PRIVATE', ownerCustomerId: customerBId },
            ],
          },
        },
        include: { document: true },
      });

      expect(customerBAuthorizedChunks).toHaveLength(1);
      expect(customerBAuthorizedChunks[0]?.document.id).toBe(publicDoc.id);
    });
  });
});
