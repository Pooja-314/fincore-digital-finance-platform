'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { CircleAlert, CircleX, Clock, FlaskConical, Inbox, Wallet } from 'lucide-react';
import { useState } from 'react';
import { useForm, useWatch } from 'react-hook-form';
import { z } from 'zod';
import { Button } from '@/components/ui/button';
import { Card, CardHeader, PageHeader } from '@/components/ui/card';
import { DataTable, DetailList, Identifier, Pagination } from '@/components/ui/data';
import { Dialog } from '@/components/ui/dialog';
import {
  Badge,
  EmptyState,
  ErrorState,
  Notice,
  Skeleton,
  SkeletonRows,
  StatusBadge,
} from '@/components/ui/feedback';
import { FilterSelect, SelectField, TextField } from '@/components/ui/fields';
import { apiRequest, ApiError, toMinorUnits, type Account, type Payment } from '@/lib/api';
import { errorMessage } from '@/lib/errors';
import { amountProblem, zodResolver } from '@/lib/forms';
import { currencyDigits, formatDateTime, formatMoney } from '@/lib/format';
import { createSubmissionKeys } from '@/lib/idempotency';
import { PAYMENTS, useAccounts, usePayments } from '@/lib/queries';

const STATUSES = [
  ['', 'Any status'],
  ['PENDING', 'Pending'],
  ['SUCCEEDED', 'Succeeded'],
  ['FAILED', 'Failed'],
] as const;

export default function PaymentsPage() {
  const [page, setPage] = useState(1);
  const [status, setStatus] = useState('');
  const accounts = useAccounts();
  const payments = usePayments({ page, limit: 10, status });
  const active = accounts.data?.filter((account) => account.status === 'ACTIVE') ?? [];

  return (
    <>
      <PageHeader
        title="Deposits"
        description="Add synthetic funds through the mock payment provider."
        action={<Badge tone="brand">Simulated</Badge>}
      />
      <div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-[22rem_minmax(0,1fr)]">
        <Card>
          {accounts.isPending ? (
            <div className="p-6">
              <Skeleton className="h-80" />
            </div>
          ) : accounts.error ? (
            <ErrorState error={accounts.error} />
          ) : active.length === 0 ? (
            <EmptyState icon={<Wallet />} title="No wallet to deposit into">
              You need an active wallet before you can add a deposit.
            </EmptyState>
          ) : (
            <DepositForm accounts={active} />
          )}
        </Card>
        <Card className="overflow-hidden">
          <CardHeader
            title="Deposit history"
            action={
              <FilterSelect
                label="Status"
                value={status}
                options={STATUSES}
                onChange={(value) => {
                  setStatus(value);
                  setPage(1);
                }}
              />
            }
          />
          <div className="mt-3">
            {payments.isPending ? (
              <SkeletonRows label="Loading deposits" />
            ) : payments.error ? (
              <ErrorState
                error={payments.error}
                onRetry={() => {
                  void payments.refetch();
                }}
              />
            ) : payments.data.items.length === 0 ? (
              <EmptyState
                icon={<Inbox />}
                title={status ? 'No deposits with this status' : 'No deposits yet'}
              >
                {status ? null : 'Deposits you start will appear here with their status.'}
              </EmptyState>
            ) : (
              <>
                <DataTable
                  caption="Deposits"
                  rows={payments.data.items}
                  rowKey={(payment) => payment.id}
                  columns={[
                    {
                      header: 'Deposit',
                      cell: (payment) => (
                        <>
                          <p className="font-medium text-navy">{payment.description}</p>
                          <p className="text-[0.8125rem] text-muted">
                            {payment.failureReason ?? formatDateTime(payment.createdAt)}
                          </p>
                        </>
                      ),
                    },
                    {
                      header: 'Reference',
                      secondary: true,
                      cell: (payment) => (
                        <Identifier value={payment.referenceId} label="reference" />
                      ),
                    },
                    {
                      header: 'Status',
                      cell: (payment) => <StatusBadge status={payment.status} />,
                    },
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
            )}
          </div>
        </Card>
      </div>
    </>
  );
}

const schema = z.object({
  accountId: z.string().min(1, 'Choose a wallet.'),
  amount: z.string().trim().min(1, 'Enter an amount.'),
  simulateFailure: z.boolean(),
});
type FormValues = z.infer<typeof schema>;

interface PaymentRequest {
  accountId: string;
  amountMinor: string;
  currencyCode: string;
  description: string;
  simulateFailure: boolean;
}

interface Review {
  request: PaymentRequest;
  wallet: string;
  digits: number;
}

/** A declined payment is a 422 whose body still holds the payment. */
function declinedPayment(error: unknown): Payment | undefined {
  if (!(error instanceof ApiError) || error.status !== 422) return undefined;
  return (error.body as { data?: { payment?: Payment } } | null)?.data?.payment;
}

function DepositForm({ accounts }: { accounts: Account[] }) {
  const queryClient = useQueryClient();
  const [keys] = useState(() => createSubmissionKeys());
  const [review, setReview] = useState<Review | null>(null);
  const [result, setResult] = useState<Payment | null>(null);
  const { register, control, handleSubmit, formState, setError, resetField } = useForm<FormValues>({
    resolver: zodResolver(schema),
    defaultValues: { accountId: accounts[0]?.id ?? '', amount: '', simulateFailure: false },
  });
  const { errors } = formState;
  const accountId = useWatch({ control, name: 'accountId' });
  const account = accounts.find(({ id }) => id === accountId);

  const deposit = useMutation({
    mutationFn: async ({ request }: Review) => {
      try {
        const response = await apiRequest<{ data: { payment: Payment } }>(PAYMENTS, {
          method: 'POST',
          headers: { 'Idempotency-Key': keys.keyFor(request) },
          body: JSON.stringify(request),
        });
        return response.data.payment;
      } catch (error) {
        const declined = declinedPayment(error);
        if (declined) return declined;
        throw error;
      }
    },
    onSuccess: async (payment) => {
      keys.clear();
      setResult(payment);
      setReview(null);
      resetField('amount');
      await queryClient.invalidateQueries({ queryKey: [PAYMENTS] });
    },
  });

  const submit = handleSubmit((values) => {
    if (!account) return;
    const digits = account.currency?.minorUnits ?? currencyDigits(account.currencyCode);
    const problem = amountProblem(values.amount, digits);
    if (problem) {
      setError('amount', { message: problem }, { shouldFocus: true });
      return;
    }
    deposit.reset();
    setResult(null);
    setReview({
      request: {
        accountId: account.id,
        amountMinor: toMinorUnits(values.amount, digits),
        currencyCode: account.currencyCode,
        description: 'Sandbox wallet deposit',
        simulateFailure: values.simulateFailure,
      },
      wallet: account.accountNumber,
      digits,
    });
  });

  return (
    <>
      <form
        noValidate
        className="space-y-5 p-5 sm:p-6"
        onSubmit={(event) => {
          void submit(event);
        }}
      >
        <h2 className="text-base font-semibold">New deposit</h2>
        {result ? <DepositResult payment={result} /> : null}
        <SelectField label="Into" error={errors.accountId?.message} {...register('accountId')}>
          {accounts.map((item) => (
            <option key={item.id} value={item.id}>
              {item.currencyCode} wallet · {item.accountNumber}
            </option>
          ))}
        </SelectField>
        <TextField
          label="Amount"
          inputMode="decimal"
          autoComplete="off"
          placeholder={account?.currency?.minorUnits === 0 ? '0' : '0.00'}
          prefix={account?.currencyCode === 'USD' ? '$' : ''}
          className="tabular h-14! text-xl font-semibold"
          error={errors.amount?.message}
          {...register('amount')}
        />
        <label className="flex cursor-pointer items-start gap-3 rounded-xl bg-canvas p-4">
          <input
            type="checkbox"
            className="mt-0.5 size-4 accent-brand"
            {...register('simulateFailure')}
          />
          <span>
            <span className="block text-sm font-medium">Simulate a decline</span>
            <span className="block text-[0.8125rem] text-muted">
              Shows what happens when a provider says no.
            </span>
          </span>
        </label>
        <Button type="submit" className="w-full">
          Review deposit
        </Button>
        <p className="flex gap-2 text-[0.8125rem] text-muted">
          <FlaskConical className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          No card or bank is charged. The balance changes once the sandbox confirms the deposit.
        </p>
      </form>

      <Dialog
        open={review !== null}
        locked={deposit.isPending}
        title="Confirm deposit"
        onClose={() => {
          setReview(null);
        }}
      >
        {review ? (
          <div className="mt-5">
            <div className="rounded-2xl bg-canvas px-5 py-6 text-center">
              <p className="text-sm text-muted">Simulated deposit</p>
              <p className="tabular mt-1 text-[2rem] leading-tight font-semibold tracking-[-0.03em] text-navy">
                {formatMoney(
                  review.request.amountMinor,
                  review.request.currencyCode,
                  review.digits,
                )}
              </p>
            </div>
            <div className="mt-3">
              <DetailList
                items={[
                  ['Into', review.wallet],
                  ['Provider', 'Mock sandbox'],
                  ['Outcome', review.request.simulateFailure ? 'Simulated decline' : 'Normal'],
                ]}
              />
            </div>
            {deposit.error ? (
              <div className="mt-3">
                <Notice tone="danger" icon={<CircleAlert aria-hidden="true" />}>
                  {errorMessage(deposit.error)}
                </Notice>
              </div>
            ) : null}
            <div className="mt-5 grid grid-cols-2 gap-3">
              <Button
                variant="secondary"
                disabled={deposit.isPending}
                onClick={() => {
                  setReview(null);
                }}
              >
                Back
              </Button>
              <Button
                busy={deposit.isPending}
                onClick={() => {
                  if (!deposit.isPending) deposit.mutate(review);
                }}
              >
                {deposit.isPending ? 'Starting' : deposit.error ? 'Try again' : 'Start deposit'}
              </Button>
            </div>
          </div>
        ) : null}
      </Dialog>
    </>
  );
}

function DepositResult({ payment }: { payment: Payment }) {
  if (payment.status === 'FAILED' || payment.status === 'CANCELLED') {
    return (
      <Notice tone="danger" icon={<CircleX aria-hidden="true" />}>
        Deposit declined. {payment.failureReason}
      </Notice>
    );
  }
  return (
    <Notice tone="warning" icon={<Clock aria-hidden="true" />}>
      <span className="font-medium">{payment.referenceId} is pending.</span> Your balance will
      change when the sandbox sends its signed confirmation.
    </Notice>
  );
}
