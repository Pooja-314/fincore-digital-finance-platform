'use client';

import { keepPreviousData, useQuery, type UseQueryResult } from '@tanstack/react-query';
import {
  apiRequest,
  type Account,
  type DeadLetter,
  type Discrepancy,
  type LedgerEntry,
  type Page,
  type Pagination,
  type Payment,
  type ReconciliationReport,
  type ReconciliationRun,
  type Transaction,
  type Transfer,
} from './api';
import { canReconcile, useUser } from './session';

interface ListResponse<T> {
  data: { items: T[] };
  pagination: Pagination;
}

type Filters = Record<string, string | number | undefined>;

async function getList<T>(path: string, filters: Filters): Promise<Page<T>> {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (value !== undefined && value !== '') search.set(key, String(value));
  }
  const response = await apiRequest<ListResponse<T>>(`${path}?${search.toString()}`);
  return { items: response.data.items, pagination: response.pagination };
}

function useList<T>(
  path: string,
  filters: Filters,
  options: { enabled?: boolean } = {},
): UseQueryResult<Page<T>> {
  return useQuery({
    queryKey: [path, filters],
    queryFn: () => getList<T>(path, filters),
    placeholderData: keepPreviousData,
    ...options,
  });
}

export const ACCOUNTS = '/api/v1/accounts';
export const TRANSACTIONS = '/api/v1/transactions';
export const PAYMENTS = '/api/v1/payments';
export const RECONCILIATION = '/api/v1/admin/reconciliation';

/** Accounts with balances. The list endpoint omits balances, so each one is read as well. */
export function useAccounts(): UseQueryResult<Account[]> {
  return useQuery({
    queryKey: [ACCOUNTS],
    queryFn: async () => {
      const { items } = await getList<Account>(ACCOUNTS, { limit: 100 });
      return Promise.all(items.map(({ id }) => fetchAccount(id)));
    },
  });
}

export function useAccount(accountId: string): UseQueryResult<Account> {
  return useQuery({
    queryKey: [ACCOUNTS, accountId],
    queryFn: () => fetchAccount(accountId),
  });
}

async function fetchAccount(accountId: string): Promise<Account> {
  const { data } = await apiRequest<{
    data: { account: Account; balances: NonNullable<Account['balances']> };
  }>(`${ACCOUNTS}/${accountId}`);
  return { ...data.account, balances: data.balances };
}

export function useLedgerEntries(
  accountId: string | undefined,
  filters: { page?: number; limit: number; direction?: string },
): UseQueryResult<Page<LedgerEntry>> {
  return useList<LedgerEntry>(`${ACCOUNTS}/${accountId ?? ''}/ledger-entries`, filters, {
    enabled: accountId !== undefined,
  });
}

export function useTransactions(filters: {
  page?: number;
  limit: number;
  journalType?: string;
  status?: string;
  accountId?: string;
}): UseQueryResult<Page<Transaction>> {
  return useList<Transaction>(TRANSACTIONS, filters);
}

export function useTransfer(transferId: string): UseQueryResult<Transfer> {
  return useQuery({
    queryKey: ['/api/v1/transfers', transferId],
    queryFn: async () =>
      (await apiRequest<{ data: { transfer: Transfer } }>(`/api/v1/transfers/${transferId}`)).data
        .transfer,
  });
}

const UNSETTLED = new Set(['CREATED', 'PENDING', 'PROCESSING']);
export const isUnsettled = (payment: Payment): boolean => UNSETTLED.has(payment.status);

export function usePayments(filters: {
  page?: number;
  limit: number;
  status?: string;
}): UseQueryResult<Page<Payment>> {
  return useQuery({
    queryKey: [PAYMENTS, filters],
    queryFn: () => getList<Payment>(PAYMENTS, filters),
    placeholderData: keepPreviousData,
    // A payment settles when a webhook arrives, so keep checking while one is waiting.
    refetchInterval: (query) => (query.state.data?.items.some(isUnsettled) ? 10_000 : false),
  });
}

export function useReconciliationReport(): UseQueryResult<ReconciliationReport> {
  const enabled = canReconcile(useUser());
  return useQuery({
    queryKey: [RECONCILIATION, 'live'],
    queryFn: async () =>
      (await apiRequest<{ data: { report: ReconciliationReport } }>(RECONCILIATION)).data.report,
    enabled,
  });
}

export function useReconciliationRuns(filters: {
  page?: number;
  limit: number;
}): UseQueryResult<Page<ReconciliationRun>> {
  const enabled = canReconcile(useUser());
  return useList<ReconciliationRun>(`${RECONCILIATION}/runs`, filters, { enabled });
}

export function useReconciliationRun(runId: string): UseQueryResult<ReconciliationRun> {
  return useQuery({
    queryKey: [RECONCILIATION, 'run', runId],
    queryFn: async () =>
      (await apiRequest<{ data: { run: ReconciliationRun } }>(`${RECONCILIATION}/runs/${runId}`))
        .data.run,
  });
}

export function useRunDiscrepancies(
  runId: string,
  filters: { page?: number; limit: number; severity?: string },
): UseQueryResult<Page<Discrepancy>> {
  return useList<Discrepancy>(`${RECONCILIATION}/runs/${runId}/discrepancies`, filters);
}

export function useDeadLetters(filters: {
  page?: number;
  limit: number;
}): UseQueryResult<Page<DeadLetter>> {
  return useList<DeadLetter>('/api/v1/admin/notifications/dead-letters', filters);
}

export interface SystemHealth {
  api: boolean;
  database: boolean;
}

/** These probes need no login. A failure is a result to show, not an error. */
export function useSystemHealth(): UseQueryResult<SystemHealth> {
  return useQuery({
    queryKey: ['health'],
    queryFn: async () => {
      const probe = (path: string) =>
        apiRequest(path).then(
          () => true,
          () => false,
        );
      const [api, database] = await Promise.all([probe('/health'), probe('/ready')]);
      return { api, database };
    },
    refetchInterval: 30_000,
  });
}
