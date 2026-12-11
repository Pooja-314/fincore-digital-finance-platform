'use client';

import { CircleAlert, FileCheck2, Landmark, ReceiptText, TriangleAlert } from 'lucide-react';
import { useEffect, useState } from 'react';
import {
  DiscrepancyTable,
  NoFindings,
  RunReconciliationButton,
  RunsTable,
} from '@/components/reconciliation';
import { Card, CardHeader, PageHeader, StatCard } from '@/components/ui/card';
import { Pagination } from '@/components/ui/data';
import { ErrorState, Notice, Skeleton, SkeletonRows } from '@/components/ui/feedback';
import { FilterSelect, Segmented } from '@/components/ui/fields';
import { EmptyState } from '@/components/ui/feedback';
import { formatCount, formatDateTime } from '@/lib/format';
import { useReconciliationReport, useReconciliationRuns } from '@/lib/queries';
import { canReconcile, useUser } from '@/lib/session';

export default function ReconciliationPage() {
  const mayReconcile = canReconcile(useUser());
  const [view, setView] = useState<'report' | 'history'>('report');

  // Read after mounting: the page is prerendered without a query string.
  useEffect(() => {
    if (new URLSearchParams(window.location.search).get('view') === 'history') setView('history');
  }, []);

  if (!mayReconcile) {
    return (
      <Card>
        <EmptyState icon={<CircleAlert />} title="You do not have access to reconciliation">
          It is available to risk analysts and administrators.
        </EmptyState>
      </Card>
    );
  }
  return (
    <>
      <PageHeader
        title="Reconciliation"
        description="Compares payments, provider events and the ledger."
        action={
          <>
            <Segmented
              label="View"
              value={view}
              onChange={setView}
              options={[
                ['report', 'Live report'],
                ['history', 'History'],
              ]}
            />
            <RunReconciliationButton />
          </>
        }
      />
      {view === 'report' ? <LiveReport /> : <History />}
    </>
  );
}

function LiveReport() {
  const report = useReconciliationReport();
  const [severity, setSeverity] = useState('');
  if (report.isPending) {
    return (
      <div className="space-y-5">
        <Skeleton className="h-32 rounded-card" />
        <Skeleton className="h-80 rounded-card" />
      </div>
    );
  }
  if (report.error) {
    return (
      <Card>
        <ErrorState
          error={report.error}
          onRetry={() => {
            void report.refetch();
          }}
        />
      </Card>
    );
  }
  const { data } = report;
  const shown = data.discrepancies.filter((item) => !severity || item.severity === severity);

  return (
    <>
      <div className="grid grid-cols-2 gap-4 max-xl:[&>:last-child]:col-span-2 sm:gap-5 xl:grid-cols-5">
        <StatCard
          label="Critical"
          value={formatCount(data.criticalCount)}
          icon={<CircleAlert />}
          tone={data.criticalCount > 0 ? 'danger' : 'success'}
        />
        <StatCard
          label="Warnings"
          value={formatCount(data.warningCount)}
          icon={<TriangleAlert />}
          tone={data.warningCount > 0 ? 'warning' : 'success'}
        />
        <StatCard
          label="Payments checked"
          value={formatCount(data.totalPaymentsExamined)}
          icon={<ReceiptText />}
        />
        <StatCard
          label="Journals checked"
          value={formatCount(data.totalLedgerJournalsExamined)}
          icon={<Landmark />}
        />
        <StatCard
          label="Records matched"
          value={formatCount(data.matchedRecords)}
          icon={<FileCheck2 />}
        />
      </div>
      {data.truncated ? (
        <div className="mt-5">
          <Notice tone="warning" icon={<TriangleAlert aria-hidden="true" />}>
            There were too many findings to list, so this report is incomplete.
          </Notice>
        </div>
      ) : null}
      <Card className="mt-5 overflow-hidden">
        <CardHeader
          title="Discrepancies"
          description={`As of ${formatDateTime(data.asOf)}`}
          action={
            data.discrepancies.length > 0 ? (
              <FilterSelect
                label="Severity"
                value={severity}
                onChange={setSeverity}
                options={[
                  ['', 'Any severity'],
                  ['CRITICAL', 'Critical'],
                  ['WARNING', 'Warning'],
                ]}
              />
            ) : null
          }
        />
        <div className="mt-3">
          {data.discrepancies.length === 0 ? (
            <NoFindings />
          ) : shown.length === 0 ? (
            <EmptyState icon={<FileCheck2 />} title="None with this severity" />
          ) : (
            <DiscrepancyTable discrepancies={shown} />
          )}
        </div>
      </Card>
    </>
  );
}

function History() {
  const [page, setPage] = useState(1);
  const runs = useReconciliationRuns({ page, limit: 15 });
  return (
    <Card className="overflow-hidden">
      <CardHeader title="Saved runs" description="A permanent record of each reconciliation" />
      <div className="mt-3">
        {runs.isPending ? (
          <SkeletonRows rows={6} label="Loading runs" />
        ) : runs.error ? (
          <ErrorState
            error={runs.error}
            onRetry={() => {
              void runs.refetch();
            }}
          />
        ) : (
          <>
            <RunsTable runs={runs.data.items} />
            <Pagination pagination={runs.data.pagination} onPage={setPage} busy={runs.isFetching} />
          </>
        )}
      </div>
    </Card>
  );
}
