'use client';

import clsx from 'clsx';
import {
  ArrowDownLeft,
  ArrowLeftRight,
  ArrowUpRight,
  ChevronRight,
  Undo2,
  type LucideIcon,
} from 'lucide-react';
import { useState } from 'react';
import type { Account, Transaction } from '@/lib/api';
import { netImpact } from '@/lib/finance';
import { currencyDigits, formatDateTime, formatMoney, humanize } from '@/lib/format';
import { DetailList, Identifier } from './ui/data';
import { Dialog } from './ui/dialog';
import { StatusBadge } from './ui/feedback';

function TransactionIcon({ transaction }: { transaction: Transaction }) {
  const { kind } = netImpact(transaction);
  const Icon: LucideIcon =
    transaction.journalType === 'REVERSAL'
      ? Undo2
      : { in: ArrowDownLeft, out: ArrowUpRight, internal: ArrowLeftRight }[kind];
  return (
    <span
      aria-hidden="true"
      className={clsx(
        'grid size-10 shrink-0 place-items-center rounded-xl',
        {
          in: 'bg-accent-soft text-accent-dark',
          out: 'bg-brand-soft text-brand',
          internal: 'bg-navy/5 text-muted',
        }[kind],
      )}
    >
      <Icon className="size-[1.125rem]" />
    </span>
  );
}

function Amount({ transaction, accounts }: { transaction: Transaction; accounts: Account[] }) {
  const { netMinor, currencyCode, kind } = netImpact(transaction);
  if (!currencyCode) return null;
  const digits = digitsFor(transaction.entries[0]?.accountId, accounts, currencyCode);
  return (
    <span className={clsx('tabular font-semibold', kind === 'in' ? 'text-success' : 'text-navy')}>
      {kind === 'in' ? '+' : ''}
      {formatMoney(netMinor, currencyCode, digits)}
    </span>
  );
}

function digitsFor(
  accountId: string | undefined,
  accounts: Account[],
  currencyCode: string,
): number {
  return (
    accounts.find(({ id }) => id === accountId)?.currency?.minorUnits ??
    currencyDigits(currencyCode)
  );
}

/** Transactions as buttons. Choosing one opens its details. */
export function TransactionList({
  transactions,
  accounts,
}: {
  transactions: Transaction[];
  accounts: Account[];
}) {
  const [selected, setSelected] = useState<Transaction | null>(null);
  return (
    <>
      <ul className="divide-y divide-line">
        {transactions.map((transaction) => (
          <li key={transaction.id}>
            <button
              type="button"
              onClick={() => {
                setSelected(transaction);
              }}
              className="group flex w-full items-center gap-3.5 px-5 py-3.5 text-left transition-colors hover:bg-canvas sm:gap-4 sm:px-6"
            >
              <TransactionIcon transaction={transaction} />
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium text-navy">
                  {transaction.description || humanize(transaction.journalType)}
                </span>
                <span className="block truncate text-[0.8125rem] text-muted">
                  {humanize(transaction.journalType)} ·{' '}
                  {formatDateTime(transaction.postedAt ?? transaction.createdAt)}
                </span>
              </span>
              {transaction.status === 'POSTED' ? null : (
                <span className="max-sm:hidden">
                  <StatusBadge status={transaction.status} />
                </span>
              )}
              <Amount transaction={transaction} accounts={accounts} />
              <ChevronRight
                aria-hidden="true"
                className="size-4 shrink-0 text-faint transition-transform group-hover:translate-x-0.5 max-sm:hidden"
              />
            </button>
          </li>
        ))}
      </ul>
      <Dialog
        open={selected !== null}
        onClose={() => {
          setSelected(null);
        }}
        title="Transaction details"
      >
        {selected ? (
          <div className="mt-5">
            <div className="rounded-2xl bg-canvas px-5 py-6 text-center">
              <p className="text-3xl tracking-[-0.03em]">
                <Amount transaction={selected} accounts={accounts} />
              </p>
              <p className="mt-1.5 text-sm text-muted">{selected.description}</p>
            </div>
            <div className="mt-3">
              <DetailList
                items={[
                  ['Status', <StatusBadge key="status" status={selected.status} />],
                  ['Type', humanize(selected.journalType)],
                  ['Posted', formatDateTime(selected.postedAt)],
                  ...selected.entries.map(
                    (entry) =>
                      [
                        entry.direction === 'CREDIT' ? 'Into' : 'From',
                        accounts.find(({ id }) => id === entry.accountId)?.accountNumber ??
                          'Wallet',
                      ] as const,
                  ),
                  [
                    'Reference',
                    <Identifier key="ref" value={selected.referenceId} label="reference" />,
                  ],
                  [
                    'Ledger journal',
                    <Identifier key="journal" value={selected.id} label="journal ID" />,
                  ],
                ]}
              />
            </div>
          </div>
        ) : null}
      </Dialog>
    </>
  );
}
