import clsx from 'clsx';
import type { ReactNode } from 'react';

export function Card({ className, children }: { className?: string; children: ReactNode }) {
  return (
    <section className={clsx('rounded-card border border-line bg-white shadow-card', className)}>
      {children}
    </section>
  );
}

export function CardHeader({
  title,
  description,
  action,
}: {
  title: string;
  description?: string | undefined;
  action?: ReactNode;
}) {
  return (
    <header className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3 px-5 pt-5 sm:px-6">
      <div className="min-w-0">
        <h2 className="text-base font-semibold">{title}</h2>
        {description ? <p className="mt-0.5 text-sm text-muted">{description}</p> : null}
      </div>
      {action}
    </header>
  );
}

export function PageHeader({
  title,
  description,
  action,
  back,
}: {
  title: string;
  description?: ReactNode;
  action?: ReactNode;
  back?: ReactNode;
}) {
  return (
    <div className="mb-6 sm:mb-8">
      {back ? <div className="mb-3">{back}</div> : null}
      <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-4">
        <div className="min-w-0">
          <h1 className="text-[1.625rem] leading-tight font-semibold sm:text-[1.875rem]">
            {title}
          </h1>
          {description ? <p className="mt-1.5 text-muted">{description}</p> : null}
        </div>
        {action ? <div className="flex flex-wrap items-center gap-2.5">{action}</div> : null}
      </div>
    </div>
  );
}

export function StatCard({
  label,
  value,
  note,
  icon,
  tone = 'neutral',
}: {
  label: string;
  value: ReactNode;
  note?: ReactNode;
  icon?: ReactNode;
  tone?: 'neutral' | 'brand' | 'accent' | 'warning' | 'danger' | 'success';
}) {
  return (
    <Card className="flex flex-col p-5">
      <div className="flex items-center justify-between gap-3">
        <p className="text-sm font-medium text-muted">{label}</p>
        {icon ? (
          <span
            className={clsx(
              'grid size-9 shrink-0 place-items-center rounded-xl [&>svg]:size-[1.125rem]',
              {
                neutral: 'bg-canvas text-muted',
                brand: 'bg-brand-soft text-brand',
                accent: 'bg-accent-soft text-accent-dark',
                warning: 'bg-warning-soft text-warning',
                danger: 'bg-danger-soft text-danger',
                success: 'bg-success-soft text-success',
              }[tone],
            )}
            aria-hidden="true"
          >
            {icon}
          </span>
        ) : null}
      </div>
      <p className="tabular mt-3 text-[1.5rem] leading-none font-semibold tracking-[-0.025em] text-navy">
        {value}
      </p>
      {note ? <p className="mt-2.5 text-[0.8125rem] text-muted">{note}</p> : null}
    </Card>
  );
}
