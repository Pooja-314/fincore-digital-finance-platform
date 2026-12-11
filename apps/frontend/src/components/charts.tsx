'use client';

import type { ReactNode } from 'react';
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import type { ReconciliationRun } from '@/lib/api';
import type { CashFlow, FlowPeriod } from '@/lib/finance';
import { formatDateTime, formatMoney, plural, toChartNumber } from '@/lib/format';

// Recharts draws SVG, so it needs the palette as values. Keep in step with globals.css.
const COLOR = {
  in: '#14b8a6',
  out: '#5146e5',
  critical: '#b23a42',
  warning: '#e0a03a',
  grid: '#e5e8f0',
  text: '#5a6478',
};
const tick = { fontSize: 12, fill: COLOR.text };

interface TooltipState<T> {
  active?: boolean;
  payload?: readonly { payload?: T }[];
}

function TooltipCard({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="rounded-xl border border-line bg-white px-3.5 py-2.5 text-[0.8125rem] shadow-lift">
      <p className="mb-1 font-medium text-navy">{title}</p>
      {children}
    </div>
  );
}

function Key({ color, label, value }: { color: string; label: string; value?: string }) {
  return (
    <span className="flex items-center gap-2">
      <span aria-hidden="true" className="size-2.5 rounded-[3px]" style={{ background: color }} />
      <span className="text-muted">{label}</span>
      {value ? <span className="tabular ml-auto pl-4 font-medium">{value}</span> : null}
    </span>
  );
}

export function FlowLegend() {
  return (
    <div className="flex gap-5 text-[0.8125rem]">
      <Key color={COLOR.in} label="Money in" />
      <Key color={COLOR.out} label="Money out" />
    </div>
  );
}

export function FlowChart({
  flow,
  currencyCode,
  digits,
  period,
}: {
  flow: CashFlow;
  currencyCode: string;
  digits: number;
  period: FlowPeriod;
}) {
  const label = (date: Date) =>
    date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
  const data = flow.buckets.map(({ start, end, inMinor, outMinor }) => ({
    label: label(start),
    title: period === 7 ? label(start) : `${label(start)} – ${label(end)}`,
    in: toChartNumber(inMinor, digits),
    out: toChartNumber(outMinor, digits),
    inText: formatMoney(inMinor, currencyCode, digits),
    outText: formatMoney(outMinor, currencyCode, digits),
  }));
  type Row = (typeof data)[number];
  const compact = new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: currencyCode,
    notation: 'compact',
    maximumFractionDigits: 1,
    minimumFractionDigits: 0,
  });

  return (
    <div
      className="h-64"
      role="img"
      aria-label={`Money in ${formatMoney(flow.inMinor, currencyCode, digits)} and money out ${formatMoney(flow.outMinor, currencyCode, digits)} over ${String(period)} days`}
    >
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={data} barGap={3} margin={{ top: 8, right: 0, bottom: 0, left: 0 }}>
          <CartesianGrid vertical={false} stroke={COLOR.grid} />
          <XAxis
            dataKey="label"
            tick={tick}
            tickLine={false}
            axisLine={false}
            tickMargin={10}
            minTickGap={28}
          />
          <YAxis
            tick={tick}
            tickLine={false}
            axisLine={false}
            width={52}
            tickFormatter={(value: number) => compact.format(value)}
          />
          <Tooltip
            cursor={{ fill: 'rgb(16 24 40 / 0.04)' }}
            content={({ active, payload }: TooltipState<Row>) => {
              const row = payload?.[0]?.payload;
              return active && row ? (
                <TooltipCard title={row.title}>
                  <Key color={COLOR.in} label="Money in" value={row.inText} />
                  <Key color={COLOR.out} label="Money out" value={row.outText} />
                </TooltipCard>
              ) : null;
            }}
          />
          <Bar
            dataKey="in"
            fill={COLOR.in}
            radius={[4, 4, 0, 0]}
            maxBarSize={22}
            isAnimationActive={false}
          />
          <Bar
            dataKey="out"
            fill={COLOR.out}
            radius={[4, 4, 0, 0]}
            maxBarSize={22}
            isAnimationActive={false}
          />
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}

/** A small balance line for the dark hero card. */
export function BalanceLine({
  points,
  currencyCode,
  digits,
}: {
  points: { at: string; balanceMinor: bigint }[];
  currencyCode: string;
  digits: number;
}) {
  const data = points.map(({ at, balanceMinor }) => ({
    at: formatDateTime(at),
    balance: toChartNumber(balanceMinor, digits),
    text: formatMoney(balanceMinor, currencyCode, digits),
  }));
  type Row = (typeof data)[number];
  return (
    <div className="h-24" role="img" aria-label="Balance after each recent transaction">
      <ResponsiveContainer width="100%" height="100%">
        <AreaChart data={data} margin={{ top: 6, right: 0, bottom: 0, left: 0 }}>
          <defs>
            <linearGradient id="balance-fill" x1="0" x2="0" y1="0" y2="1">
              <stop offset="0" stopColor="#14b8a6" stopOpacity={0.28} />
              <stop offset="1" stopColor="#14b8a6" stopOpacity={0} />
            </linearGradient>
          </defs>
          <YAxis hide domain={['dataMin', 'dataMax']} padding={{ top: 4, bottom: 12 }} />
          <Tooltip
            cursor={{ stroke: 'rgb(255 255 255 / 0.25)' }}
            content={({ active, payload }: TooltipState<Row>) => {
              const row = payload?.[0]?.payload;
              return active && row ? (
                <TooltipCard title={row.text}>
                  <span className="text-muted">{row.at}</span>
                </TooltipCard>
              ) : null;
            }}
          />
          <Area
            dataKey="balance"
            type="stepAfter"
            stroke="#2dd4bf"
            strokeWidth={2}
            fill="url(#balance-fill)"
            isAnimationActive={false}
          />
        </AreaChart>
      </ResponsiveContainer>
    </div>
  );
}

/** Findings saved by each reconciliation run, oldest first. */
export function RunsChart({ runs }: { runs: ReconciliationRun[] }) {
  const data = runs.map((run) => ({
    label: new Date(run.startedAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }),
    id: run.id,
    title: formatDateTime(run.startedAt),
    critical: run.criticalCount,
    warning: run.warningCount,
  }));
  type Row = (typeof data)[number];
  return (
    <div
      className="h-52"
      role="img"
      aria-label={`Critical findings and warnings in the last ${plural(runs.length, 'run')}`}
    >
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={data} margin={{ top: 8, right: 0, bottom: 0, left: 0 }}>
          <CartesianGrid vertical={false} stroke={COLOR.grid} />
          <XAxis
            dataKey="id"
            tick={tick}
            tickLine={false}
            axisLine={false}
            tickMargin={10}
            minTickGap={24}
            tickFormatter={(id: string) => data.find((row) => row.id === id)?.label ?? ''}
          />
          <YAxis
            tick={tick}
            tickLine={false}
            axisLine={false}
            width={28}
            allowDecimals={false}
            domain={[0, (max: number) => Math.max(max, 2)]}
          />
          <Tooltip
            cursor={{ fill: 'rgb(16 24 40 / 0.04)' }}
            content={({ active, payload }: TooltipState<Row>) => {
              const row = payload?.[0]?.payload;
              return active && row ? (
                <TooltipCard title={row.title}>
                  <Key color={COLOR.critical} label="Critical" value={String(row.critical)} />
                  <Key color={COLOR.warning} label="Warnings" value={String(row.warning)} />
                </TooltipCard>
              ) : null;
            }}
          />
          <Bar
            dataKey="critical"
            stackId="findings"
            fill={COLOR.critical}
            maxBarSize={26}
            isAnimationActive={false}
          />
          <Bar
            dataKey="warning"
            stackId="findings"
            fill={COLOR.warning}
            maxBarSize={26}
            isAnimationActive={false}
          />
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}

export function FindingsLegend() {
  return (
    <div className="flex gap-5 text-[0.8125rem]">
      <Key color={COLOR.critical} label="Critical" />
      <Key color={COLOR.warning} label="Warnings" />
    </div>
  );
}
