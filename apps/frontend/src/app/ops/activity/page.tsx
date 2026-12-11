'use client';

import { Inbox } from 'lucide-react';
import { useState } from 'react';
import { Card, PageHeader } from '@/components/ui/card';
import { DataTable, Identifier, Pagination } from '@/components/ui/data';
import { EmptyState, ErrorState, SkeletonRows, StatusBadge } from '@/components/ui/feedback';
import { Segmented } from '@/components/ui/fields';
import type { Transaction } from '@/lib/api';
import { formatDateTime, formatMoney, humanize } from '@/lib/format';
import { usePayments, useTransactions } from '@/lib/queries';

export default function ActivityPage() {
  const [view, setView] = useState<'journals' | 'payments'>('journals');
  return (
    <>
      <PageHeader
        title="Activity"
        description="Every ledger posting and payment on the platform."
        action={
          <Segmented
            label="Records"
            value={view}
            onChange={setView}
            options={[
              ['journals', 'Ledger'],
              ['payments', 'Payments'],
            ]}
          />
        }
      />
      <Card className="overflow-hidden pt-2">
        {view === 'journals' ? <Journals /> : <Payments />}
      </Card>
    </>
  );
}

/** A balanced journal's size is the total of its debits. */
function journalTotal({ entries }: Transaction): string {
  const debits = entries.filter(({ direction }) => direction === 'DEBIT');
  const currencyCode = debits[0]?.currencyCode;
  if (!currencyCode) return '—';
  if (debits.some((entry) => entry.currencyCode !== currencyCode)) return 'Several currencies';
  return formatMoney(
    debits.reduce((sum, { amountMinor }) => sum + BigInt(amountMinor), 0n),
    currencyCode,
  );
}

function Journals() {
  const [page, setPage] = useState(1);
  const journals = useTransactions({ page, limit: 20 });
  if (journals.isPending) return <SkeletonRows rows={8} label="Loading the ledger" />;
  if (journals.error) return <ErrorState error={journals.error} />;
  if (journals.data.items.length === 0) {
    return <EmptyState icon={<Inbox />} title="No ledger postings yet" />;
  }
  return (
    <>
      <DataTable
        caption="Ledger journals"
        rows={journals.data.items}
        rowKey={({ id }) => id}
        columns={[
          {
            header: 'Journal',
            cell: (journal) => (
              <>
                <p className="font-medium text-navy">{journal.description}</p>
                <p className="text-[0.8125rem] text-muted">
                  {formatDateTime(journal.postedAt ?? journal.createdAt)}
                </p>
              </>
            ),
          },
          {
            header: 'Type',
            secondary: true,
            cell: (journal) => humanize(journal.journalType),
          },
          {
            header: 'Reference',
            secondary: true,
            cell: (journal) => <Identifier value={journal.referenceId} label="reference" />,
          },
          { header: 'Status', cell: (journal) => <StatusBadge status={journal.status} /> },
          {
            header: 'Amount',
            align: 'right',
            cell: (journal) => (
              <span className="font-semibold text-navy">{journalTotal(journal)}</span>
            ),
          },
        ]}
      />
      <Pagination
        pagination={journals.data.pagination}
        onPage={setPage}
        busy={journals.isFetching}
      />
    </>
  );
}

function Payments() {
  const [page, setPage] = useState(1);
  const payments = usePayments({ page, limit: 20 });
  if (payments.isPending) return <SkeletonRows rows={8} label="Loading payments" />;
  if (payments.error) return <ErrorState error={payments.error} />;
  if (payments.data.items.length === 0) {
    return <EmptyState icon={<Inbox />} title="No payments yet" />;
  }
  return (
    <>
      <DataTable
        caption="Payments"
        rows={payments.data.items}
        rowKey={({ id }) => id}
        columns={[
          {
            header: 'Payment',
            cell: (payment) => (
              <>
                <p className="font-medium text-navy">{payment.description}</p>
                <p className="text-[0.8125rem] text-muted">{formatDateTime(payment.createdAt)}</p>
              </>
            ),
          },
          {
            header: 'Reference',
            secondary: true,
            cell: (payment) => <Identifier value={payment.referenceId} label="reference" />,
          },
          {
            header: 'Provider reference',
            secondary: true,
            cell: (payment) =>
              payment.providerReference ? (
                <Identifier value={payment.providerReference} label="provider reference" />
              ) : (
                <span className="text-muted">—</span>
              ),
          },
          { header: 'Status', cell: (payment) => <StatusBadge status={payment.status} /> },
          {
            header: 'Amount',
            align: 'right',
            cell: (payment) => (
              <span className="font-semibold text-navy">
                {formatMoney(payment.amountMinor, payment.currencyCode)}
              </span>
            ),
          },
        ]}
      />
      <Pagination
        pagination={payments.data.pagination}
        onPage={setPage}
        busy={payments.isFetching}
      />
    </>
  );
}
