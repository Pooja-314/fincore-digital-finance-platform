'use client';

import { ArrowRight, Wallet } from 'lucide-react';
import Link from 'next/link';
import { Card, PageHeader } from '@/components/ui/card';
import { EmptyState, ErrorState, Skeleton, StatusBadge } from '@/components/ui/feedback';
import { currencyDigits, formatMoney, humanize } from '@/lib/format';
import { useAccounts } from '@/lib/queries';

export default function AccountsPage() {
  const accounts = useAccounts();
  return (
    <>
      <PageHeader title="Wallets" description="Balances are calculated from the ledger." />
      {accounts.isPending ? (
        <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
          <Skeleton className="h-52 rounded-card" />
          <Skeleton className="h-52 rounded-card" />
        </div>
      ) : accounts.error ? (
        <Card>
          <ErrorState
            error={accounts.error}
            onRetry={() => {
              void accounts.refetch();
            }}
          />
        </Card>
      ) : accounts.data.length === 0 ? (
        <Card>
          <EmptyState icon={<Wallet />} title="No wallet yet">
            A wallet has not been added to your account. It will appear here once it has.
          </EmptyState>
        </Card>
      ) : (
        <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
          {accounts.data.map((account) => {
            const digits = account.currency?.minorUnits ?? currencyDigits(account.currencyCode);
            return (
              <Link
                key={account.id}
                href={`/accounts/${account.id}`}
                className="group rounded-card border border-line bg-white p-6 shadow-card transition-[border-color,box-shadow] hover:border-brand/35 hover:shadow-lift"
              >
                <div className="flex items-start justify-between gap-4">
                  <span
                    aria-hidden="true"
                    className="grid size-11 place-items-center rounded-xl bg-navy text-xs font-semibold text-white"
                  >
                    {account.currencyCode}
                  </span>
                  <StatusBadge status={account.status} />
                </div>
                <p className="mt-6 text-sm text-muted">Available balance</p>
                <p className="tabular mt-1 text-[2rem] leading-tight font-semibold tracking-[-0.03em] text-navy">
                  {formatMoney(
                    account.balances?.availableBalanceMinor ?? '0',
                    account.currencyCode,
                    digits,
                  )}
                </p>
                <div className="mt-5 flex items-center justify-between gap-4 border-t border-line pt-4 text-sm">
                  <span className="truncate text-muted">
                    {humanize(account.accountType)} · {account.accountNumber}
                  </span>
                  <ArrowRight
                    aria-hidden="true"
                    className="size-4 shrink-0 text-faint transition-transform group-hover:translate-x-0.5 group-hover:text-brand"
                  />
                </div>
              </Link>
            );
          })}
        </div>
      )}
    </>
  );
}
