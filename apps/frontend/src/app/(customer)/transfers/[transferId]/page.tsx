'use client';

import { ArrowLeft } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { Card, PageHeader } from '@/components/ui/card';
import { DetailList, Identifier } from '@/components/ui/data';
import { ErrorState, Skeleton, StatusBadge } from '@/components/ui/feedback';
import { currencyDigits, formatDateTime, formatMoney } from '@/lib/format';
import { useAccounts, useTransfer } from '@/lib/queries';

export default function TransferPage() {
  const { transferId } = useParams<{ transferId: string }>();
  const transfer = useTransfer(transferId);
  const accounts = useAccounts();
  const own = (accountId: string) => accounts.data?.find(({ id }) => id === accountId);
  const party = (accountId: string) =>
    own(accountId)?.accountNumber ?? (
      <Identifier key={accountId} value={accountId} label="account ID" />
    );

  return (
    <>
      <PageHeader
        title="Transfer"
        back={
          <Link
            href="/transfers"
            className="inline-flex items-center gap-1.5 text-sm font-medium text-muted hover:text-ink"
          >
            <ArrowLeft className="size-4" aria-hidden="true" /> Transfers
          </Link>
        }
      />
      <Card className="max-w-xl">
        {transfer.isPending ? (
          <div className="p-6">
            <Skeleton className="h-72" />
          </div>
        ) : transfer.error ? (
          <ErrorState error={transfer.error} />
        ) : (
          <div className="p-5 sm:p-6">
            <div className="flex items-start justify-between gap-4">
              <p className="tabular text-[2rem] leading-tight font-semibold tracking-[-0.03em] text-navy">
                {formatMoney(
                  transfer.data.amountMinor,
                  transfer.data.currencyCode,
                  own(transfer.data.sourceAccountId)?.currency?.minorUnits ??
                    currencyDigits(transfer.data.currencyCode),
                )}
              </p>
              <StatusBadge status={transfer.data.status} />
            </div>
            <p className="mt-1 text-muted">{transfer.data.description}</p>
            <div className="mt-5 border-t border-line pt-2">
              <DetailList
                items={[
                  ['From', party(transfer.data.sourceAccountId)],
                  ['To', party(transfer.data.destinationAccountId)],
                  ['Sent', formatDateTime(transfer.data.createdAt)],
                  [
                    'Reference',
                    <Identifier key="ref" value={transfer.data.referenceId} label="reference" />,
                  ],
                  [
                    'Ledger journal',
                    <Identifier key="journal" value={transfer.data.journalId} label="journal ID" />,
                  ],
                ]}
              />
            </div>
          </div>
        )}
      </Card>
    </>
  );
}
