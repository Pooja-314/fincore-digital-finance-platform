'use client';

import { ArrowLeft, Inbox, Send } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { ButtonLink } from '@/components/ui/button';
import { Card, CardHeader, PageHeader, StatCard } from '@/components/ui/card';
import { DataTable, DetailList, Identifier, Pagination } from '@/components/ui/data';
import {
  EmptyState,
  ErrorState,
  Skeleton,
  SkeletonRows,
  StatusBadge,
} from '@/components/ui/feedback';
import { Segmented } from '@/components/ui/fields';
import { currencyDigits, formatDate, formatDateTime, formatMoney, humanize } from '@/lib/format';
import { useAccount, useLedgerEntries } from '@/lib/queries';

const DIRECTIONS = [
  ['', 'All'],
  ['CREDIT', 'In'],
  ['DEBIT', 'Out'],
] as const;

export default function AccountPage() {
  const { accountId } = useParams<{ accountId: string }>();
  const [page, setPage] = useState(1);
  const [direction, setDirection] = useState<'' | 'CREDIT' | 'DEBIT'>('');
  const account = useAccount(accountId);
  const entries = useLedgerEntries(accountId, { page, limit: 10, direction });
  const back = (
    <Link
      href="/accounts"
      className="inline-flex items-center gap-1.5 text-sm font-medium text-muted hover:text-ink"
    >
      <ArrowLeft className="size-4" aria-hidden="true" /> Wallets
    </Link>
  );

  if (account.isPending) {
    return (
      <div className="space-y-5">
        <Skeleton className="h-12 w-64" />
        <Skeleton className="h-28 rounded-card" />
        <Skeleton className="h-96 rounded-card" />
      </div>
    );
  }
  if (account.error) {
    return (
      <>
        {back}
        <Card className="mt-4">
          <ErrorState error={account.error} />
        </Card>
      </>
    );
  }

  const { currencyCode, balances, currency } = account.data;
  const digits = currency?.minorUnits ?? currencyDigits(currencyCode);
  const money = (minor: string | undefined) => formatMoney(minor ?? '0', currencyCode, digits);

  return (
    <>
      <PageHeader
        back={back}
        title={`${currencyCode} wallet`}
        description={account.data.accountNumber}
        action={
          account.data.status === 'ACTIVE' ? (
            <ButtonLink href="/transfers">
              <Send className="size-4" aria-hidden="true" /> Send money
            </ButtonLink>
          ) : null
        }
      />
      <div className="grid grid-cols-2 gap-4 max-sm:[&>:first-child]:col-span-2 sm:grid-cols-3 sm:gap-5">
        <StatCard label="Available" value={money(balances?.availableBalanceMinor)} />
        <StatCard label="On hold" value={money(balances?.activeHoldsMinor)} />
        <StatCard label="Ledger balance" value={money(balances?.ledgerBalanceMinor)} />
      </div>
      <div className="mt-5 grid grid-cols-1 items-start gap-5 xl:grid-cols-[minmax(0,1fr)_20rem]">
        <Card className="overflow-hidden">
          <CardHeader
            title="Ledger entries"
            action={
              <Segmented
                label="Direction"
                value={direction}
                options={DIRECTIONS}
                onChange={(value) => {
                  setDirection(value);
                  setPage(1);
                }}
              />
            }
          />
          <div className="mt-3">
            {entries.isPending ? (
              <SkeletonRows label="Loading ledger entries" />
            ) : entries.error ? (
              <ErrorState
                error={entries.error}
                onRetry={() => {
                  void entries.refetch();
                }}
              />
            ) : entries.data.items.length === 0 ? (
              <EmptyState icon={<Inbox />} title="No entries to show" />
            ) : (
              <>
                <DataTable
                  caption="Ledger entries"
                  rows={entries.data.items}
                  rowKey={(entry) => entry.id}
                  columns={[
                    {
                      header: 'Entry',
                      cell: (entry) => (
                        <div className="min-w-0">
                          <p className="font-medium text-navy">{entry.journal.description}</p>
                          <p className="text-[0.8125rem] text-muted">
                            {formatDateTime(entry.postedAt)}
                          </p>
                        </div>
                      ),
                    },
                    {
                      header: 'Type',
                      secondary: true,
                      cell: (entry) => humanize(entry.journal.journalType),
                    },
                    {
                      header: 'Reference',
                      secondary: true,
                      cell: (entry) => (
                        <Identifier value={entry.journal.referenceId} label="reference" />
                      ),
                    },
                    {
                      header: 'Amount',
                      align: 'right',
                      cell: (entry) => (
                        <span
                          className={
                            entry.direction === 'CREDIT'
                              ? 'font-semibold whitespace-nowrap text-success'
                              : 'font-semibold whitespace-nowrap text-navy'
                          }
                        >
                          {entry.direction === 'CREDIT' ? '+' : '−'}
                          {formatMoney(entry.amountMinor, entry.currencyCode, digits)}
                        </span>
                      ),
                    },
                  ]}
                />
                <Pagination
                  pagination={entries.data.pagination}
                  onPage={setPage}
                  busy={entries.isFetching}
                />
              </>
            )}
          </div>
        </Card>
        <Card className="px-5 pt-5 pb-3 sm:px-6">
          <h2 className="text-base font-semibold">Wallet details</h2>
          <div className="mt-2">
            <DetailList
              items={[
                ['Status', <StatusBadge key="status" status={account.data.status} />],
                ['Currency', currency?.name ?? currencyCode],
                ['Type', humanize(account.data.accountType)],
                ['Opened', formatDate(account.data.createdAt)],
                ['Account ID', <Identifier key="id" value={accountId} label="account ID" />],
              ]}
            />
          </div>
          <p className="border-t border-line py-3 text-[0.8125rem] text-muted">
            Share the account ID with someone who wants to send you money.
          </p>
        </Card>
      </div>
    </>
  );
}
