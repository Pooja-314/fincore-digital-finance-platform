import type { LedgerEntry, Transaction } from './api';

/** Figures shown on the dashboard. Every one is derived from records the API returned. */
export interface FlowBucket {
  start: Date;
  end: Date;
  inMinor: bigint;
  outMinor: bigint;
}

export interface CashFlow {
  buckets: FlowBucket[];
  inMinor: bigint;
  outMinor: bigint;
  count: number;
}

export const FLOW_PERIODS = [7, 30, 90] as const;
export type FlowPeriod = (typeof FLOW_PERIODS)[number];

/** What a transaction did to the customer's own wallets. Wallets are credit-normal. */
export function netImpact(transaction: Transaction): {
  netMinor: bigint;
  currencyCode: string | undefined;
  kind: 'in' | 'out' | 'internal';
} {
  let netMinor = 0n;
  for (const entry of transaction.entries) {
    const amount = BigInt(entry.amountMinor);
    netMinor += entry.direction === 'CREDIT' ? amount : -amount;
  }
  return {
    netMinor,
    currencyCode: transaction.entries[0]?.currencyCode,
    kind: netMinor > 0n ? 'in' : netMinor < 0n ? 'out' : 'internal',
  };
}

function startOfDay(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

function addDays(date: Date, days: number): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
}

const STEP_DAYS: Record<FlowPeriod, number> = { 7: 1, 30: 3, 90: 9 };

/** Money in and out over equal steps. Moves between own wallets are neither. */
export function cashFlow(
  transactions: Transaction[],
  currencyCode: string,
  days: FlowPeriod,
  now = new Date(),
): CashFlow {
  const step = STEP_DAYS[days];
  const bucketCount = days / step;
  const firstDay = addDays(startOfDay(now), 1 - bucketCount * step);
  const buckets: FlowBucket[] = Array.from({ length: bucketCount }, (_, index) => ({
    start: addDays(firstDay, index * step),
    end: addDays(firstDay, (index + 1) * step - 1),
    inMinor: 0n,
    outMinor: 0n,
  }));
  const flow: CashFlow = { buckets, inMinor: 0n, outMinor: 0n, count: 0 };

  for (const transaction of transactions) {
    if (transaction.status !== 'POSTED' && transaction.status !== 'REVERSED') continue;
    const impact = netImpact(transaction);
    if (impact.currencyCode !== currencyCode) continue;
    const at = new Date(transaction.postedAt ?? transaction.createdAt);
    const bucket = buckets.filter(({ start }) => start <= at).at(-1);
    if (!bucket || at > now) continue;
    flow.count += 1;
    if (impact.netMinor > 0n) {
      bucket.inMinor += impact.netMinor;
      flow.inMinor += impact.netMinor;
    } else {
      bucket.outMinor -= impact.netMinor;
      flow.outMinor -= impact.netMinor;
    }
  }
  return flow;
}

/** Walks back from the current ledger balance through entries, newest first. */
export function balanceHistory(
  currentMinor: string,
  newestFirst: Pick<LedgerEntry, 'direction' | 'amountMinor' | 'postedAt'>[],
): { at: string; balanceMinor: bigint }[] {
  let balance = BigInt(currentMinor);
  const points: { at: string; balanceMinor: bigint }[] = [];
  for (const entry of newestFirst) {
    if (!entry.postedAt) continue;
    points.push({ at: entry.postedAt, balanceMinor: balance });
    const amount = BigInt(entry.amountMinor);
    balance -= entry.direction === 'CREDIT' ? amount : -amount;
  }
  return points.reverse();
}
