import clsx from 'clsx';
import { CircleAlert, RefreshCw } from 'lucide-react';
import type { ReactNode } from 'react';
import { errorMessage, errorReference } from '@/lib/errors';
import { humanize } from '@/lib/format';
import { Button } from './button';

export type Tone = 'success' | 'warning' | 'danger' | 'brand' | 'neutral';

const STATUS_TONES: Record<string, Tone> = {
  ACTIVE: 'success',
  COMPLETED: 'success',
  POSTED: 'success',
  SUCCEEDED: 'success',
  PENDING: 'warning',
  PROCESSING: 'warning',
  CREATED: 'warning',
  RUNNING: 'warning',
  FROZEN: 'warning',
  WARNING: 'warning',
  FAILED: 'danger',
  CRITICAL: 'danger',
  CANCELLED: 'neutral',
  VOIDED: 'neutral',
  REVERSED: 'brand',
};

export function Badge({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <span
      className={clsx(
        'inline-flex items-center gap-1.5 rounded-full py-0.5 pr-2.5 pl-2 text-[0.8125rem] font-medium whitespace-nowrap',
        {
          success: 'bg-success-soft text-success',
          warning: 'bg-warning-soft text-warning',
          danger: 'bg-danger-soft text-danger',
          brand: 'bg-brand-soft text-brand-dark',
          neutral: 'bg-navy/5 text-muted',
        }[tone],
      )}
    >
      <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
      {children}
    </span>
  );
}

export function StatusBadge({ status }: { status: string }) {
  return <Badge tone={STATUS_TONES[status] ?? 'neutral'}>{humanize(status)}</Badge>;
}

export function Skeleton({ className }: { className?: string }) {
  return (
    <div
      className={clsx(
        'animate-shimmer rounded-lg bg-[linear-gradient(100deg,#e9ecf3_40%,#f5f6fa_50%,#e9ecf3_60%)] bg-[length:200%_100%]',
        className,
      )}
    />
  );
}

export function SkeletonRows({ rows = 5, label }: { rows?: number; label: string }) {
  return (
    <div role="status" className="divide-y divide-line px-5 sm:px-6">
      <span className="sr-only">{label}</span>
      {Array.from({ length: rows }, (_, index) => (
        <div key={index} className="flex items-center gap-4 py-4">
          <Skeleton className="size-10 shrink-0 rounded-xl" />
          <div className="flex-1 space-y-2">
            <Skeleton className="h-3.5 w-2/5" />
            <Skeleton className="h-3 w-1/4" />
          </div>
          <Skeleton className="h-4 w-20" />
        </div>
      ))}
    </div>
  );
}

export function EmptyState({
  icon,
  title,
  children,
  action,
}: {
  icon: ReactNode;
  title: string;
  children?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="flex flex-col items-center px-6 py-12 text-center">
      <span
        aria-hidden="true"
        className="relative grid size-14 place-items-center rounded-2xl bg-brand-soft text-brand ring-8 ring-canvas [&>svg]:size-6"
      >
        {icon}
      </span>
      <h3 className="mt-6 font-semibold">{title}</h3>
      {children ? <div className="mt-1.5 max-w-sm text-sm text-muted">{children}</div> : null}
      {action ? <div className="mt-5">{action}</div> : null}
    </div>
  );
}

export function ErrorState({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  const reference = errorReference(error);
  return (
    <div role="alert" className="flex flex-col items-center px-6 py-12 text-center">
      <span
        aria-hidden="true"
        className="grid size-14 place-items-center rounded-2xl bg-danger-soft text-danger"
      >
        <CircleAlert className="size-6" />
      </span>
      <h3 className="mt-4 font-semibold">This could not be loaded</h3>
      <p className="mt-1.5 max-w-sm text-sm text-muted">{errorMessage(error)}</p>
      {reference ? (
        <p className="mt-2 text-xs break-all text-muted">Reference {reference}</p>
      ) : null}
      {onRetry ? (
        <Button variant="secondary" size="sm" className="mt-5" onClick={onRetry}>
          <RefreshCw className="size-4" aria-hidden="true" /> Try again
        </Button>
      ) : null}
    </div>
  );
}

export function Notice({
  tone,
  icon,
  children,
}: {
  tone: Exclude<Tone, 'neutral'>;
  icon?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div
      role={tone === 'danger' ? 'alert' : 'note'}
      className={clsx(
        'flex gap-3 rounded-xl px-4 py-3 text-sm [&>svg]:mt-0.5 [&>svg]:size-4 [&>svg]:shrink-0',
        {
          success: 'bg-success-soft text-success',
          warning: 'bg-warning-soft text-warning',
          danger: 'bg-danger-soft text-danger',
          brand: 'bg-brand-soft text-brand-dark',
        }[tone],
      )}
    >
      {icon}
      <div className="min-w-0">{children}</div>
    </div>
  );
}
