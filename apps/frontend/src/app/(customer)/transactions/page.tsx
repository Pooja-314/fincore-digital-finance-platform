'use client';

import { Inbox, Search, X } from 'lucide-react';
import { useState } from 'react';
import { TransactionList } from '@/components/transactions';
import { Button } from '@/components/ui/button';
import { Card, PageHeader } from '@/components/ui/card';
import { Pagination } from '@/components/ui/data';
import { EmptyState, ErrorState, SkeletonRows } from '@/components/ui/feedback';
import { FilterSelect } from '@/components/ui/fields';
import { useAccounts, useTransactions } from '@/lib/queries';

const TYPES = [
  ['', 'All types'],
  ['TRANSFER', 'Transfers'],
  ['DEPOSIT', 'Deposits'],
  ['REVERSAL', 'Reversals'],
  ['FEE', 'Fees'],
  ['ADJUSTMENT', 'Adjustments'],
] as const;
const STATUSES = [
  ['', 'Any status'],
  ['POSTED', 'Posted'],
  ['REVERSED', 'Reversed'],
] as const;

export default function TransactionsPage() {
  const [page, setPage] = useState(1);
  const [journalType, setJournalType] = useState('');
  const [status, setStatus] = useState('');
  const [accountId, setAccountId] = useState('');
  const [search, setSearch] = useState('');
  const accounts = useAccounts();
  const transactions = useTransactions({ page, limit: 20, journalType, status, accountId });

  const term = search.trim().toLowerCase();
  const matches = (transactions.data?.items ?? []).filter(
    ({ description, referenceId }) =>
      !term || description.toLowerCase().includes(term) || referenceId.toLowerCase().includes(term),
  );
  const filtered = Boolean(journalType || status || accountId || term);
  const change = (set: (value: string) => void) => (value: string) => {
    set(value);
    setPage(1);
  };
  const clear = () => {
    setJournalType('');
    setStatus('');
    setAccountId('');
    setSearch('');
    setPage(1);
  };

  return (
    <>
      <PageHeader title="Activity" description="Every posting to your wallets, newest first." />
      <Card className="overflow-hidden">
        <div className="flex flex-col gap-2.5 border-b border-line p-4 sm:p-5 lg:flex-row lg:items-center">
          <label className="relative flex-1">
            <span className="sr-only">Search this page</span>
            <Search
              aria-hidden="true"
              className="pointer-events-none absolute top-3 left-3.5 size-4 text-muted"
            />
            <input
              type="search"
              placeholder="Search this page"
              value={search}
              onChange={(event) => {
                setSearch(event.target.value);
              }}
              className="h-10 w-full rounded-xl border border-line bg-white pr-3.5 pl-10 text-sm transition-colors placeholder:text-muted hover:border-faint"
            />
          </label>
          <div className="grid grid-cols-2 gap-2.5 sm:flex">
            {(accounts.data?.length ?? 0) > 1 ? (
              <FilterSelect
                label="Wallet"
                value={accountId}
                onChange={change(setAccountId)}
                options={[
                  ['', 'All wallets'],
                  ...(accounts.data ?? []).map(
                    ({ id, accountNumber }) => [id, accountNumber] as const,
                  ),
                ]}
              />
            ) : null}
            <FilterSelect
              label="Type"
              value={journalType}
              onChange={change(setJournalType)}
              options={TYPES}
            />
            <FilterSelect
              label="Status"
              value={status}
              onChange={change(setStatus)}
              options={STATUSES}
            />
            {filtered ? (
              <Button variant="ghost" size="sm" className="h-10" onClick={clear}>
                <X className="size-4" aria-hidden="true" /> Clear
              </Button>
            ) : null}
          </div>
        </div>
        {transactions.isPending ? (
          <SkeletonRows rows={8} label="Loading activity" />
        ) : transactions.error ? (
          <ErrorState
            error={transactions.error}
            onRetry={() => {
              void transactions.refetch();
            }}
          />
        ) : matches.length === 0 ? (
          <EmptyState
            icon={<Inbox />}
            title={filtered ? 'Nothing matches' : 'No activity yet'}
            action={
              filtered ? (
                <Button variant="secondary" size="sm" onClick={clear}>
                  Clear filters
                </Button>
              ) : null
            }
          >
            {filtered
              ? 'Try a different search or filter.'
              : 'Your transfers and deposits will appear here.'}
          </EmptyState>
        ) : (
          <div className={transactions.isPlaceholderData ? 'opacity-60 transition-opacity' : ''}>
            <TransactionList transactions={matches} accounts={accounts.data ?? []} />
          </div>
        )}
        {transactions.data ? (
          <Pagination
            pagination={transactions.data.pagination}
            onPage={setPage}
            busy={transactions.isFetching}
          />
        ) : null}
      </Card>
    </>
  );
}
