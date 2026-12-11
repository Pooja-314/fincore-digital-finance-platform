'use client';

import { BellRing, CircleCheck } from 'lucide-react';
import { useState } from 'react';
import { Card, CardHeader, PageHeader, StatCard } from '@/components/ui/card';
import { DataTable, Identifier, Pagination } from '@/components/ui/data';
import { EmptyState, ErrorState, SkeletonRows } from '@/components/ui/feedback';
import { formatCount, formatDateTime, humanize } from '@/lib/format';
import { useDeadLetters } from '@/lib/queries';

export default function NotificationsPage() {
  const [page, setPage] = useState(1);
  const deadLetters = useDeadLetters({ page, limit: 20 });
  const total = deadLetters.data?.pagination.total;

  return (
    <>
      <PageHeader
        title="Notifications"
        description="Messages that failed every delivery attempt. Delivery is simulated."
      />
      <div className="mb-5 sm:max-w-xs">
        <StatCard
          label="Undelivered"
          value={total === undefined ? '—' : formatCount(total)}
          icon={<BellRing />}
          tone={total ? 'warning' : 'success'}
        />
      </div>
      <Card className="overflow-hidden">
        <CardHeader title="Dead letters" />
        <div className="mt-3">
          {deadLetters.isPending ? (
            <SkeletonRows label="Loading notifications" />
          ) : deadLetters.error ? (
            <ErrorState
              error={deadLetters.error}
              onRetry={() => {
                void deadLetters.refetch();
              }}
            />
          ) : deadLetters.data.items.length === 0 ? (
            <EmptyState icon={<CircleCheck />} title="Nothing is stuck">
              Every notification was delivered or is still being retried.
            </EmptyState>
          ) : (
            <>
              <DataTable
                caption="Undelivered notifications"
                rows={deadLetters.data.items}
                rowKey={({ id }) => id}
                columns={[
                  {
                    header: 'Notification',
                    cell: (item) => (
                      <>
                        <p className="font-medium text-navy">{humanize(item.eventType)}</p>
                        <p className="text-[0.8125rem] text-muted">{humanize(item.channel)}</p>
                      </>
                    ),
                  },
                  {
                    header: 'About',
                    secondary: true,
                    cell: (item) => (
                      <span className="inline-flex items-center gap-2">
                        {humanize(item.resourceType)}
                        <Identifier value={item.resourceId} label="record ID" />
                      </span>
                    ),
                  },
                  {
                    header: 'Attempts',
                    align: 'right',
                    cell: (item) =>
                      `${formatCount(item.attemptCount)} of ${formatCount(item.maxAttempts)}`,
                  },
                  {
                    header: 'Stopped trying',
                    align: 'right',
                    cell: (item) => formatDateTime(item.deadLetteredAt),
                  },
                ]}
              />
              <Pagination
                pagination={deadLetters.data.pagination}
                onPage={setPage}
                busy={deadLetters.isFetching}
              />
            </>
          )}
        </div>
      </Card>
    </>
  );
}
