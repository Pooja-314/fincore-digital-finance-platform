'use client';

import {
  ArrowDownLeft,
  ArrowRight,
  ArrowUpRight,
  Inbox,
  Plus,
  Send,
  Wallet,
  type LucideIcon,
} from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { BalanceLine, FlowChart, FlowLegend } from '@/components/charts';
import { TransactionList } from '@/components/transactions';
import { ButtonLink } from '@/components/ui/button';
import { Card, CardHeader } from '@/components/ui/card';
import { EmptyState, ErrorState, Skeleton, SkeletonRows } from '@/components/ui/feedback';
import { Segmented } from '@/components/ui/fields';
import type { Account } from '@/lib/api';
import { balanceHistory, cashFlow, FLOW_PERIODS, type FlowPeriod } from '@/lib/finance';
import { currencyDigits, formatCount, formatMoney, plural } from '@/lib/format';
import { useAccounts, useLedgerEntries, useTransactions } from '@/lib/queries';
import { useUser } from '@/lib/session';

const HISTORY_LIMIT = 100;

export default function DashboardPage() {
  const user = useUser();
  const accounts = useAccounts();
  const transactions = useTransactions({ limit: HISTORY_LIMIT });
  const firstName = user.customer?.fullName.split(' ')[0];

  return (
    <>
      <div className="mb-6 sm:mb-8">
        <p className="text-sm text-muted">
          {new Date().toLocaleDateString('en-GB', {
            weekday: 'long',
            day: 'numeric',
            month: 'long',
          })}
        </p>
        <h1 className="mt-1 text-[1.75rem] leading-tight font-semibold sm:text-[2.125rem]">
          {greeting()}
          {firstName ? `, ${firstName}` : ''}
        </h1>
      </div>

      {accounts.isPending ? (
        <Skeleton className="h-64 rounded-[1.25rem]" />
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
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-[minmax(0,1fr)_17rem]">
          <BalanceCard accounts={accounts.data} />
          <div className="grid grid-cols-2 gap-4 lg:grid-cols-1 lg:gap-5">
            <ActionCard
              href="/transfers"
              icon={Send}
              title="Send money"
              text="Move funds to another wallet"
            />
            <ActionCard
              href="/payments"
              icon={Plus}
              title="Add a deposit"
              text="Simulated, through the sandbox"
            />
          </div>
        </div>
      )}

      {accounts.data?.length === 0 ? null : (
        <div className="mt-5 grid grid-cols-1 gap-5 xl:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]">
          <FlowCard accounts={accounts.data ?? []} transactions={transactions} />
          <Card className="overflow-hidden">
            <CardHeader
              title="Recent activity"
              action={
                <Link
                  href="/transactions"
                  className="inline-flex items-center gap-1 text-sm font-medium text-brand hover:underline"
                >
                  View all <ArrowRight className="size-4" aria-hidden="true" />
                </Link>
              }
            />
            <div className="mt-3">
              {transactions.isPending ? (
                <SkeletonRows label="Loading recent activity" />
              ) : transactions.error ? (
                <ErrorState
                  error={transactions.error}
                  onRetry={() => {
                    void transactions.refetch();
                  }}
                />
              ) : transactions.data.items.length === 0 ? (
                <EmptyState
                  icon={<Inbox />}
                  title="No activity yet"
                  action={
                    <ButtonLink href="/payments" variant="secondary" size="sm">
                      Add a deposit
                    </ButtonLink>
                  }
                >
                  Your transfers and deposits will appear here.
                </EmptyState>
              ) : (
                <TransactionList
                  transactions={transactions.data.items.slice(0, 6)}
                  accounts={accounts.data ?? []}
                />
              )}
            </div>
          </Card>
        </div>
      )}
    </>
  );
}

function greeting(): string {
  const hour = new Date().getHours();
  return hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
}

function totalsByCurrency(accounts: Account[]) {
  const totals = new Map<
    string,
    { availableMinor: bigint; heldMinor: bigint; digits: number; wallets: number }
  >();
  for (const account of accounts) {
    const total = totals.get(account.currencyCode) ?? {
      availableMinor: 0n,
      heldMinor: 0n,
      digits: account.currency?.minorUnits ?? currencyDigits(account.currencyCode),
      wallets: 0,
    };
    total.availableMinor += BigInt(account.balances?.availableBalanceMinor ?? '0');
    total.heldMinor += BigInt(account.balances?.activeHoldsMinor ?? '0');
    total.wallets += 1;
    totals.set(account.currencyCode, total);
  }
  return totals;
}

/** Different currencies are never added together. The first wallet's currency leads. */
function BalanceCard({ accounts }: { accounts: Account[] }) {
  const lead = accounts[0];
  const totals = totalsByCurrency(accounts);
  const inLead = accounts.filter(({ currencyCode }) => currencyCode === lead?.currencyCode);
  // With one wallet the line is exact. Several wallets would need their histories merged.
  const only = inLead.length === 1 ? inLead[0] : undefined;
  const entries = useLedgerEntries(only?.id, { limit: 50 });
  const total = lead ? totals.get(lead.currencyCode) : undefined;
  if (!lead || !total) return null;

  const points =
    only && entries.data
      ? balanceHistory(only.balances?.ledgerBalanceMinor ?? '0', entries.data.items)
      : [];
  const others = [...totals].filter(([currencyCode]) => currencyCode !== lead.currencyCode);

  return (
    <section className="relative flex flex-col overflow-hidden rounded-[1.25rem] bg-navy text-white">
      <div className="relative z-10 p-6 sm:p-8">
        <div className="flex items-start justify-between gap-4">
          <p className="text-sm font-medium text-white/70">Available balance</p>
          <span className="rounded-full bg-white/10 px-3 py-1 text-[0.8125rem] font-medium">
            {plural(total.wallets, `${lead.currencyCode} wallet`)}
          </span>
        </div>
        <p className="tabular mt-3 text-[2.75rem] leading-none font-semibold tracking-[-0.04em] sm:text-[3.75rem]">
          {formatMoney(total.availableMinor, lead.currencyCode, total.digits)}
        </p>
        <div className="mt-5 flex flex-wrap gap-x-8 gap-y-2 text-sm text-white/70">
          <span>
            On hold{' '}
            <span className="tabular ml-1 font-medium text-white">
              {formatMoney(total.heldMinor, lead.currencyCode, total.digits)}
            </span>
          </span>
          {others.map(([currencyCode, other]) => (
            <span key={currencyCode}>
              {currencyCode}{' '}
              <span className="tabular ml-1 font-medium text-white">
                {formatMoney(other.availableMinor, currencyCode, other.digits)}
              </span>
            </span>
          ))}
          {only ? <span>{only.accountNumber}</span> : null}
        </div>
      </div>
      <div className="mt-auto">
        {points.length > 2 ? (
          <BalanceLine points={points} currencyCode={lead.currencyCode} digits={total.digits} />
        ) : (
          <div className="h-8" />
        )}
      </div>
    </section>
  );
}

function ActionCard({
  href,
  icon: Icon,
  title,
  text,
}: {
  href: string;
  icon: LucideIcon;
  title: string;
  text: string;
}) {
  return (
    <Link
      href={href}
      className="group flex flex-col justify-between gap-5 rounded-card border border-line bg-white p-5 shadow-card transition-[border-color,box-shadow] hover:border-brand/35 hover:shadow-lift"
    >
      <span className="flex items-start justify-between">
        <span
          aria-hidden="true"
          className="grid size-11 place-items-center rounded-xl bg-brand-soft text-brand transition-colors group-hover:bg-brand group-hover:text-white"
        >
          <Icon className="size-5" />
        </span>
        <ArrowUpRight
          aria-hidden="true"
          className="size-5 text-faint transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-brand"
        />
      </span>
      <span>
        <span className="block font-semibold text-navy">{title}</span>
        <span className="mt-0.5 block text-sm text-muted">{text}</span>
      </span>
    </Link>
  );
}

function FlowCard({
  accounts,
  transactions,
}: {
  accounts: Account[];
  transactions: ReturnType<typeof useTransactions>;
}) {
  const [period, setPeriod] = useState<FlowPeriod>(30);
  const lead = accounts[0];
  const currencyCode = lead?.currencyCode ?? 'USD';
  const digits = lead?.currency?.minorUnits ?? currencyDigits(currencyCode);
  const flow = cashFlow(transactions.data?.items ?? [], currencyCode, period);
  const total = transactions.data?.pagination.total ?? 0;
  const money = (minor: bigint) => formatMoney(minor, currencyCode, digits);

  return (
    <Card>
      <CardHeader
        title="Money in and out"
        action={
          <Segmented
            label="Period"
            value={period}
            onChange={setPeriod}
            options={FLOW_PERIODS.map((days) => [days, `${String(days)} days`] as const)}
          />
        }
      />
      {transactions.isPending || !lead ? (
        <div className="p-6">
          <Skeleton className="h-80" />
        </div>
      ) : transactions.error ? (
        <ErrorState error={transactions.error} />
      ) : (
        <div className="p-5 sm:p-6">
          <dl className="grid grid-cols-2 gap-x-4 gap-y-5 sm:grid-cols-4">
            <Metric label="Money in" value={money(flow.inMinor)} icon={ArrowDownLeft} />
            <Metric label="Money out" value={money(flow.outMinor)} icon={ArrowUpRight} />
            <Metric label="Net change" value={money(flow.inMinor - flow.outMinor)} />
            <Metric label="Transactions" value={formatCount(flow.count)} />
          </dl>
          {flow.count === 0 ? (
            <EmptyState icon={<Inbox />} title={`No activity in the last ${String(period)} days`} />
          ) : (
            <div className="mt-6 space-y-4">
              <FlowChart flow={flow} currencyCode={currencyCode} digits={digits} period={period} />
              <div className="flex flex-wrap items-center justify-between gap-2">
                <FlowLegend />
                {total > HISTORY_LIMIT ? (
                  <p className="text-[0.8125rem] text-muted">
                    From your latest {HISTORY_LIMIT} transactions
                  </p>
                ) : null}
              </div>
            </div>
          )}
        </div>
      )}
    </Card>
  );
}

function Metric({ label, value, icon: Icon }: { label: string; value: string; icon?: LucideIcon }) {
  return (
    <div>
      <dt className="flex items-center gap-1.5 text-sm text-muted">
        {Icon ? <Icon className="size-4" aria-hidden="true" /> : null}
        {label}
      </dt>
      <dd className="tabular mt-1 text-lg font-semibold tracking-[-0.02em] text-navy">{value}</dd>
    </div>
  );
}
