'use client';

import { ArrowLeft, FileCheck2 } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { DiscrepancyTable, NoFindings } from '@/components/reconciliation';
import { Card, CardHeader, PageHeader, StatCard } from '@/components/ui/card';
import { DetailList, Identifier, Pagination } from '@/components/ui/data';
import {
  EmptyState,
  ErrorState,
  Skeleton,
  SkeletonRows,
  StatusBadge,
} from '@/components/ui/feedback';
import { FilterSelect } from '@/components/ui/fields';
import { formatCount, formatDateTime, humanize } from '@/lib/format';
import { useReconciliationRun, useRunDiscrepancies } from '@/lib/queries';

export default function RunPage() {
  const { runId } = useParams<{ runId: string }>();
  const [page, setPage] = useState(1);
  const [severity, setSeverity] = useState('');
  const run = useReconciliationRun(runId);
  const discrepancies = useRunDiscrepancies(runId, { page, limit: 20, severity });

  const header = (
    <PageHeader
      title="Reconciliation run"
      description={run.data ? formatDateTime(run.data.startedAt) : undefined}
      action={run.data ? <StatusBadge status={run.data.status} /> : null}
      back={
        <Link
          href="/ops/reconciliation?view=history"
          className="inline-flex items-center gap-1.5 text-sm font-medium text-muted hover:text-ink"
        >
          <ArrowLeft className="size-4" aria-hidden="true" /> All runs
        </Link>
      }
    />
  );

  if (run.isPending) {
    return (
      <>
        {header}
        <Skeleton className="h-80 rounded-card" />
      </>
    );
  }
  if (run.error) {
    return (
      <>
        {header}
        <Card>
          <ErrorState error={run.error} />
        </Card>
      </>
    );
  }
  const { data } = run;

  return (
    <>
      {header}
      <div className="grid grid-cols-2 gap-4 sm:gap-5 xl:grid-cols-4">
        <StatCard label="Critical" value={formatCount(data.criticalCount)} />
        <StatCard label="Warnings" value={formatCount(data.warningCount)} />
        <StatCard label="Payments checked" value={formatCount(data.totalPaymentsExamined)} />
        <StatCard label="Records matched" value={formatCount(data.matchedRecords)} />
      </div>
      <div className="mt-5 grid grid-cols-1 items-start gap-5 xl:grid-cols-[minmax(0,1fr)_21rem]">
        <Card className="overflow-hidden">
          <CardHeader
            title="Discrepancies"
            action={
              data.discrepancyCount > 0 ? (
                <FilterSelect
                  label="Severity"
                  value={severity}
                  onChange={(value) => {
                    setSeverity(value);
                    setPage(1);
                  }}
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
            {discrepancies.isPending ? (
              <SkeletonRows label="Loading discrepancies" />
            ) : discrepancies.error ? (
              <ErrorState error={discrepancies.error} />
            ) : discrepancies.data.items.length > 0 ? (
              <>
                <DiscrepancyTable discrepancies={discrepancies.data.items} />
                <Pagination
                  pagination={discrepancies.data.pagination}
                  onPage={setPage}
                  busy={discrepancies.isFetching}
                />
              </>
            ) : data.status !== 'COMPLETED' ? (
              <EmptyState icon={<FileCheck2 />} title="This run has no report">
                {data.failureReason ?? 'It has not finished.'}
              </EmptyState>
            ) : severity ? (
              <EmptyState icon={<FileCheck2 />} title="None with this severity" />
            ) : (
              <NoFindings />
            )}
          </div>
        </Card>
        <Card className="px-5 pt-5 pb-3 sm:px-6">
          <h2 className="text-base font-semibold">Run details</h2>
          <div className="mt-2">
            <DetailList
              items={[
                ['Trigger', humanize(data.trigger)],
                ['Data as of', formatDateTime(data.asOf)],
                ['Finished', formatDateTime(data.completedAt)],
                ['Events checked', formatCount(data.totalWebhookEventsExamined)],
                ['Journals checked', formatCount(data.totalLedgerJournalsExamined)],
                ['Run ID', <Identifier key="id" value={data.id} label="run ID" />],
              ]}
            />
          </div>
        </Card>
      </div>
    </>
  );
}
