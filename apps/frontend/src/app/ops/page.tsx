'use client';

import clsx from 'clsx';
import {
  ArrowRight,
  BellOff,
  Database,
  RefreshCw,
  Scale,
  Server,
  type LucideIcon,
} from 'lucide-react';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { FindingsLegend, RunsChart } from '@/components/charts';
import {
  FindingsByType,
  findingsSummary,
  NoFindings,
  RunReconciliationButton,
  RunsTable,
} from '@/components/reconciliation';
import { Button } from '@/components/ui/button';
import { Card, CardHeader, PageHeader } from '@/components/ui/card';
import { EmptyState, ErrorState, Skeleton, SkeletonRows } from '@/components/ui/feedback';
import { formatCount, formatDateTime, plural } from '@/lib/format';
import {
  useDeadLetters,
  useReconciliationReport,
  useReconciliationRuns,
  useSystemHealth,
} from '@/lib/queries';
import { canReconcile, useUser } from '@/lib/session';

export default function OpsOverviewPage() {
  const mayReconcile = canReconcile(useUser());
  const health = useSystemHealth();
  const report = useReconciliationReport();
  const runs = useReconciliationRuns({ limit: 20 });
  const deadLetters = useDeadLetters({ limit: 20 });

  const refresh = () => {
    void health.refetch();
    void deadLetters.refetch();
    if (mayReconcile) {
      void report.refetch();
      void runs.refetch();
    }
  };
  const refreshing =
    health.isFetching || deadLetters.isFetching || report.isFetching || runs.isFetching;

  return (
    <>
      <PageHeader
        title="Overview"
        description={
          report.data ? `Live check as of ${formatDateTime(report.data.asOf)}` : 'Service status'
        }
        action={
          <>
            <Button variant="secondary" busy={refreshing} onClick={refresh}>
              {refreshing ? null : <RefreshCw className="size-4" aria-hidden="true" />} Refresh
            </Button>
            {mayReconcile ? <RunReconciliationButton /> : null}
          </>
        }
      />

      <Card className="grid grid-cols-1 divide-line max-sm:divide-y sm:grid-cols-2 xl:grid-cols-4 xl:divide-x">
        <Indicator
          icon={Server}
          label="API"
          state={health.data ? (health.data.api ? 'good' : 'bad') : 'unknown'}
          value={health.data ? (health.data.api ? 'Online' : 'Unreachable') : 'Checking'}
        />
        <Indicator
          icon={Database}
          label="Database"
          state={health.data ? (health.data.database ? 'good' : 'bad') : 'unknown'}
          value={health.data ? (health.data.database ? 'Ready' : 'Not ready') : 'Checking'}
        />
        {mayReconcile ? (
          <Indicator
            icon={Scale}
            label="Ledger and payments"
            state={
              report.data
                ? report.data.criticalCount > 0
                  ? 'bad'
                  : report.data.warningCount > 0
                    ? 'warn'
                    : 'good'
                : report.error
                  ? 'bad'
                  : 'unknown'
            }
            value={
              report.data
                ? findingsSummary(report.data.criticalCount, report.data.warningCount)
                : report.error
                  ? 'Check failed'
                  : 'Checking'
            }
          />
        ) : null}
        <Indicator
          icon={BellOff}
          label="Notifications"
          state={
            deadLetters.data
              ? deadLetters.data.pagination.total > 0
                ? 'warn'
                : 'good'
              : deadLetters.error
                ? 'bad'
                : 'unknown'
          }
          value={
            deadLetters.data
              ? deadLetters.data.pagination.total > 0
                ? `${formatCount(deadLetters.data.pagination.total)} undelivered`
                : 'None undelivered'
              : deadLetters.error
                ? 'Check failed'
                : 'Checking'
          }
        />
      </Card>

      {mayReconcile ? (
        <>
          <div className="mt-5 grid grid-cols-1 gap-5 xl:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)]">
            <Card>
              <CardHeader
                title="Discrepancies now"
                action={<MoreLink href="/ops/reconciliation">See each one</MoreLink>}
              />
              {report.isPending ? (
                <div className="p-6">
                  <Skeleton className="h-52" />
                </div>
              ) : report.error ? (
                <ErrorState error={report.error} />
              ) : (
                <>
                  <div className="p-5 sm:p-6">
                    {report.data.discrepancies.length === 0 ? (
                      <NoFindings />
                    ) : (
                      <FindingsByType discrepancies={report.data.discrepancies} />
                    )}
                  </div>
                  <dl className="grid grid-cols-2 gap-x-4 gap-y-4 border-t border-line px-5 py-5 sm:grid-cols-4 sm:px-6">
                    <Count label="Payments" value={report.data.totalPaymentsExamined} />
                    <Count label="Events" value={report.data.totalWebhookEventsExamined} />
                    <Count label="Journals" value={report.data.totalLedgerJournalsExamined} />
                    <Count label="Matched" value={report.data.matchedRecords} />
                  </dl>
                </>
              )}
            </Card>
            <Card className="flex flex-col">
              <CardHeader
                title="Findings by run"
                description="The last 20 saved runs"
                action={<FindingsLegend />}
              />
              <div className="flex flex-1 flex-col justify-center p-5 sm:p-6">
                {runs.isPending ? (
                  <Skeleton className="h-52" />
                ) : runs.error ? (
                  <ErrorState error={runs.error} />
                ) : runs.data.items.length === 0 ? (
                  <EmptyState icon={<Scale />} title="No saved runs yet">
                    Run reconciliation to start a history.
                  </EmptyState>
                ) : (
                  <RunsChart runs={[...runs.data.items].reverse()} />
                )}
              </div>
            </Card>
          </div>
          <Card className="mt-5 overflow-hidden">
            <CardHeader
              title="Recent runs"
              action={<MoreLink href="/ops/reconciliation?view=history">Full history</MoreLink>}
            />
            <div className="mt-3">
              {runs.isPending ? (
                <SkeletonRows rows={4} label="Loading runs" />
              ) : runs.error ? (
                <ErrorState error={runs.error} />
              ) : (
                <RunsTable runs={runs.data.items.slice(0, 5)} />
              )}
            </div>
          </Card>
        </>
      ) : (
        <Card className="mt-5">
          <EmptyState
            icon={<BellOff />}
            title={
              deadLetters.data
                ? plural(deadLetters.data.pagination.total, 'undelivered notification')
                : 'Notifications'
            }
            action={<MoreLink href="/ops/notifications">Open notifications</MoreLink>}
          >
            Reconciliation is available to risk analysts and administrators.
          </EmptyState>
        </Card>
      )}
    </>
  );
}

type State = 'good' | 'warn' | 'bad' | 'unknown';

function Indicator({
  icon: Icon,
  label,
  value,
  state,
}: {
  icon: LucideIcon;
  label: string;
  value: string;
  state: State;
}) {
  return (
    <div className="flex items-center gap-4 p-5 sm:p-6">
      <span
        aria-hidden="true"
        className={clsx(
          'grid size-11 shrink-0 place-items-center rounded-xl transition-colors',
          {
            good: 'bg-success-soft text-success',
            warn: 'bg-warning-soft text-warning',
            bad: 'bg-danger-soft text-danger',
            unknown: 'bg-navy/5 text-muted',
          }[state],
        )}
      >
        <Icon className="size-5" />
      </span>
      <div className="min-w-0">
        <p className="text-sm text-muted">{label}</p>
        <p className="truncate text-lg font-semibold tracking-[-0.015em] text-navy">{value}</p>
      </div>
    </div>
  );
}

function Count({ label, value }: { label: string; value: number }) {
  return (
    <div>
      <dt className="text-sm text-muted">{label}</dt>
      <dd className="tabular mt-0.5 text-lg font-semibold text-navy">{formatCount(value)}</dd>
    </div>
  );
}

function MoreLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <Link
      href={href}
      className="inline-flex items-center gap-1 text-sm font-medium text-brand hover:underline"
    >
      {children} <ArrowRight className="size-4" aria-hidden="true" />
    </Link>
  );
}
