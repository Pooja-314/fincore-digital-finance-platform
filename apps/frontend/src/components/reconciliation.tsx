'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { CircleAlert, CircleCheck, Play, Scale } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { apiRequest, type Discrepancy, type ReconciliationRun } from '@/lib/api';
import { errorMessage } from '@/lib/errors';
import { formatCount, formatDateTime, humanize, plural } from '@/lib/format';
import { createSubmissionKeys } from '@/lib/idempotency';
import { RECONCILIATION } from '@/lib/queries';
import { Button } from './ui/button';
import { DataTable, Identifier } from './ui/data';
import { Dialog } from './ui/dialog';
import { EmptyState, Notice, StatusBadge } from './ui/feedback';

export function RunReconciliationButton() {
  const router = useRouter();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [keys] = useState(() => createSubmissionKeys());
  const run = useMutation({
    mutationFn: async () => {
      const response = await apiRequest<{ data: { runId: string } }>(`${RECONCILIATION}/run`, {
        method: 'POST',
        headers: { 'Idempotency-Key': keys.keyFor({}) },
      });
      return response.data.runId;
    },
    onSuccess: async (runId) => {
      keys.clear();
      setOpen(false);
      await queryClient.invalidateQueries({ queryKey: [`${RECONCILIATION}/runs`] });
      router.push(`/ops/reconciliation/${runId}`);
    },
    onError: () => {
      // A failed run is saved as failed, so trying again must start a new one.
      keys.clear();
    },
  });

  return (
    <>
      <Button
        onClick={() => {
          run.reset();
          setOpen(true);
        }}
      >
        <Play className="size-4" aria-hidden="true" /> Run reconciliation
      </Button>
      <Dialog
        open={open}
        locked={run.isPending}
        title="Run reconciliation?"
        onClose={() => {
          setOpen(false);
        }}
      >
        <p className="mt-3 text-muted">
          This compares payments, provider events and the ledger, then saves the result. Saved runs
          cannot be edited or deleted. No balances change.
        </p>
        {run.error ? (
          <div className="mt-4">
            <Notice tone="danger" icon={<CircleAlert aria-hidden="true" />}>
              {errorMessage(run.error)}
            </Notice>
          </div>
        ) : null}
        <div className="mt-6 grid grid-cols-2 gap-3">
          <Button
            variant="secondary"
            disabled={run.isPending}
            onClick={() => {
              setOpen(false);
            }}
          >
            Cancel
          </Button>
          <Button
            busy={run.isPending}
            onClick={() => {
              if (!run.isPending) run.mutate();
            }}
          >
            {run.isPending ? 'Running' : 'Run now'}
          </Button>
        </div>
      </Dialog>
    </>
  );
}

const SEVERITY_ORDER = { CRITICAL: 0, WARNING: 1, INFO: 2 };
const SEVERITY_BAR = { CRITICAL: 'bg-danger', WARNING: 'bg-[#e0a03a]', INFO: 'bg-brand' };

/** Findings counted by type, the most serious first. */
export function FindingsByType({ discrepancies }: { discrepancies: Discrepancy[] }) {
  const groups = new Map<string, { severity: Discrepancy['severity']; count: number }>();
  for (const { type, severity } of discrepancies) {
    const group = groups.get(type);
    if (group) group.count += 1;
    else groups.set(type, { severity, count: 1 });
  }
  const rows = [...groups].sort(
    ([, a], [, b]) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || b.count - a.count,
  );
  const largest = Math.max(1, ...rows.map(([, { count }]) => count));

  return (
    <ul className="space-y-4">
      {rows.map(([type, { severity, count }]) => (
        <li key={type}>
          <div className="flex items-center justify-between gap-4 text-sm">
            <span className="min-w-0 truncate font-medium">{humanize(type)}</span>
            <span className="flex shrink-0 items-center gap-3">
              <StatusBadge status={severity} />
              <span className="tabular w-8 text-right font-semibold text-navy">
                {formatCount(count)}
              </span>
            </span>
          </div>
          <div aria-hidden="true" className="mt-2 h-1.5 overflow-hidden rounded-full bg-navy/5">
            <div
              className={clsx('h-full rounded-full', SEVERITY_BAR[severity])}
              style={{ width: `${String((count / largest) * 100)}%` }}
            />
          </div>
        </li>
      ))}
    </ul>
  );
}

export function NoFindings() {
  return (
    <div className="flex flex-col items-center px-6 py-10 text-center">
      <span className="grid size-14 place-items-center rounded-2xl bg-success-soft text-success">
        <CircleCheck className="size-6" aria-hidden="true" />
      </span>
      <h3 className="mt-4 font-semibold">No discrepancies</h3>
      <p className="mt-1 text-sm text-muted">Payments, events and the ledger agree.</p>
    </div>
  );
}

export function DiscrepancyTable({ discrepancies }: { discrepancies: Discrepancy[] }) {
  return (
    <DataTable
      caption="Discrepancies"
      rows={discrepancies}
      rowKey={({ fingerprint }) => fingerprint}
      columns={[
        {
          header: 'Finding',
          cell: ({ type, details }) => (
            <div className="max-w-2xl">
              <p className="font-medium text-navy">{humanize(type)}</p>
              <p className="mt-0.5 text-[0.8125rem] text-muted wrap-anywhere">{details}</p>
            </div>
          ),
        },
        { header: 'Severity', cell: ({ severity }) => <StatusBadge status={severity} /> },
        {
          header: 'Provider reference',
          secondary: true,
          cell: ({ providerReference }) =>
            providerReference ? (
              <Identifier value={providerReference} label="provider reference" />
            ) : (
              <span className="text-muted">—</span>
            ),
        },
        {
          header: 'Payment',
          secondary: true,
          cell: ({ paymentId }) =>
            paymentId ? (
              <Identifier value={paymentId} label="payment ID" />
            ) : (
              <span className="text-muted">—</span>
            ),
        },
      ]}
    />
  );
}

export function RunsTable({ runs }: { runs: ReconciliationRun[] }) {
  if (runs.length === 0) {
    return (
      <EmptyState icon={<Scale />} title="No saved runs yet">
        Run reconciliation to save the first result.
      </EmptyState>
    );
  }
  return (
    <DataTable
      caption="Reconciliation runs"
      rows={runs}
      rowKey={({ id }) => id}
      columns={[
        {
          header: 'Started',
          cell: (run) => (
            <Link
              href={`/ops/reconciliation/${run.id}`}
              className="font-medium whitespace-nowrap text-brand hover:underline"
            >
              {formatDateTime(run.startedAt)}
            </Link>
          ),
        },
        { header: 'Status', cell: (run) => <StatusBadge status={run.status} /> },
        { header: 'Trigger', secondary: true, cell: (run) => humanize(run.trigger) },
        {
          header: 'Payments',
          align: 'right',
          secondary: true,
          cell: (run) => formatCount(run.totalPaymentsExamined),
        },
        {
          header: 'Critical',
          align: 'right',
          cell: (run) => (
            <span className={run.criticalCount > 0 ? 'font-semibold text-danger' : ''}>
              {formatCount(run.criticalCount)}
            </span>
          ),
        },
        {
          header: 'Warnings',
          align: 'right',
          secondary: true,
          cell: (run) => formatCount(run.warningCount),
        },
      ]}
    />
  );
}

export function findingsSummary(critical: number, warnings: number): string {
  if (critical === 0 && warnings === 0) return 'No findings';
  return [
    critical > 0 ? `${formatCount(critical)} critical` : '',
    warnings > 0 ? plural(warnings, 'warning') : '',
  ]
    .filter(Boolean)
    .join(', ');
}
