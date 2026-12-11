'use client';

import clsx from 'clsx';
import { Check, ChevronLeft, ChevronRight, Copy } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import type { Pagination as PaginationData } from '@/lib/api';
import { formatCount } from '@/lib/format';
import { Button } from './button';

export function CopyButton({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => {
      setCopied(false);
    }, 2000);
    return () => {
      clearTimeout(timer);
    };
  }, [copied]);

  return (
    <button
      type="button"
      aria-label={copied ? 'Copied' : label}
      title={copied ? 'Copied' : label}
      onClick={() => {
        navigator.clipboard.writeText(value).then(
          () => {
            setCopied(true);
          },
          () => undefined,
        );
      }}
      className="inline-grid size-8 shrink-0 place-items-center rounded-lg text-muted transition-colors hover:bg-navy/5 hover:text-ink"
    >
      {copied ? (
        <Check className="size-4 text-success" aria-hidden="true" />
      ) : (
        <Copy className="size-4" aria-hidden="true" />
      )}
    </button>
  );
}

export function Pagination({
  pagination,
  onPage,
  busy,
}: {
  pagination: PaginationData;
  onPage: (page: number) => void;
  busy: boolean;
}) {
  const { page, limit, total, totalPages } = pagination;
  if (total <= limit && page === 1) return null;
  return (
    <nav
      aria-label="Pages"
      className="flex items-center justify-between gap-4 border-t border-line px-5 py-3.5 sm:px-6"
    >
      <p className="tabular text-sm text-muted">
        {formatCount((page - 1) * limit + 1)}–{formatCount(Math.min(page * limit, total))} of{' '}
        {formatCount(total)}
      </p>
      <div className="flex gap-2">
        <Button
          variant="secondary"
          size="sm"
          disabled={page <= 1 || busy}
          onClick={() => {
            onPage(page - 1);
          }}
        >
          <ChevronLeft className="size-4" aria-hidden="true" />
          <span className="max-sm:sr-only">Previous</span>
        </Button>
        <Button
          variant="secondary"
          size="sm"
          disabled={page >= totalPages || busy}
          onClick={() => {
            onPage(page + 1);
          }}
        >
          <span className="max-sm:sr-only">Next</span>
          <ChevronRight className="size-4" aria-hidden="true" />
        </Button>
      </div>
    </nav>
  );
}

export function DetailList({ items }: { items: readonly (readonly [string, ReactNode])[] }) {
  return (
    <dl className="divide-y divide-line">
      {items.map(([term, value]) => (
        <div key={term} className="flex items-center justify-between gap-6 py-3">
          <dt className="shrink-0 text-sm text-muted">{term}</dt>
          <dd className="min-w-0 text-right text-sm font-medium wrap-anywhere">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** A long identifier that stays on one line and can be copied. */
export function Identifier({ value, label }: { value: string; label: string }) {
  return (
    <span className="inline-flex max-w-full items-center gap-1">
      <span className="truncate" title={value}>
        {value.length > 20 ? `${value.slice(0, 8)}…${value.slice(-6)}` : value}
      </span>
      <CopyButton value={value} label={`Copy ${label}`} />
    </span>
  );
}

export interface Column<T> {
  header: string;
  cell: (row: T) => ReactNode;
  align?: 'right';
  /** Hidden on small screens, where the row is shown as a block. */
  secondary?: boolean;
}

export function DataTable<T>({
  caption,
  columns,
  rows,
  rowKey,
}: {
  caption: string;
  columns: readonly Column<T>[];
  rows: readonly T[];
  rowKey: (row: T) => string;
}) {
  return (
    <div className="relative overflow-x-auto">
      <table className="w-full text-left text-sm">
        <caption className="sr-only">{caption}</caption>
        <thead>
          <tr className="border-b border-line">
            {columns.map(({ header, align, secondary }) => (
              <th
                key={header}
                scope="col"
                className={clsx(
                  'px-3 py-3 font-medium whitespace-nowrap text-muted first:pl-5 last:pr-5 sm:first:pl-6 sm:last:pr-6',
                  align === 'right' && 'text-right',
                  secondary && 'max-lg:hidden',
                )}
              >
                {header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-line">
          {rows.map((row) => (
            <tr key={rowKey(row)} className="transition-colors hover:bg-canvas">
              {columns.map(({ header, cell, align, secondary }) => (
                <td
                  key={header}
                  className={clsx(
                    'px-3 py-3.5 first:pl-5 last:pr-5 sm:first:pl-6 sm:last:pr-6',
                    align === 'right' && 'tabular text-right',
                    secondary && 'max-lg:hidden',
                  )}
                >
                  {cell(row)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
