'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ArrowLeftRight, CircleAlert, CircleCheck, ShieldCheck, Wallet } from 'lucide-react';
import { useState } from 'react';
import { useForm, useWatch } from 'react-hook-form';
import { z } from 'zod';
import { TransactionList } from '@/components/transactions';
import { Button, ButtonLink } from '@/components/ui/button';
import { Card, CardHeader, PageHeader } from '@/components/ui/card';
import { DetailList, Identifier } from '@/components/ui/data';
import { Dialog } from '@/components/ui/dialog';
import {
  EmptyState,
  ErrorState,
  Notice,
  Skeleton,
  SkeletonRows,
  StatusBadge,
} from '@/components/ui/feedback';
import { SelectField, TextField } from '@/components/ui/fields';
import { apiRequest, toMinorUnits, type Account, type Transfer } from '@/lib/api';
import { errorMessage } from '@/lib/errors';
import { amountProblem, isAccountId, zodResolver } from '@/lib/forms';
import { currencyDigits, formatMoney, humanize } from '@/lib/format';
import { createSubmissionKeys } from '@/lib/idempotency';
import { ACCOUNTS, TRANSACTIONS, useAccounts, useTransactions } from '@/lib/queries';
import { loadRecipients, saveRecipient } from '@/lib/recipients';
import { useUser } from '@/lib/session';

const NEW_RECIPIENT = 'new';

interface TransferRequest {
  sourceAccountId: string;
  destinationAccountId: string;
  amountMinor: string;
  currencyCode: string;
  description: string;
}

interface Review {
  request: TransferRequest;
  recipientName: string;
  from: string;
  digits: number;
  saveAs: string;
}

const digitsOf = (account: Account): number =>
  account.currency?.minorUnits ?? currencyDigits(account.currencyCode);

export default function TransfersPage() {
  const accounts = useAccounts();
  const recent = useTransactions({ limit: 5, journalType: 'TRANSFER' });
  const active = accounts.data?.filter(({ status }) => status === 'ACTIVE') ?? [];

  return (
    <>
      <PageHeader
        title="Transfers"
        description="Send synthetic funds to another FinCore wallet. They arrive immediately."
      />
      <div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)]">
        <Card>
          {accounts.isPending ? (
            <div className="p-6">
              <Skeleton className="h-96" />
            </div>
          ) : accounts.error ? (
            <ErrorState
              error={accounts.error}
              onRetry={() => {
                void accounts.refetch();
              }}
            />
          ) : active.length === 0 ? (
            <EmptyState icon={<Wallet />} title="No wallet to send from">
              You need an active wallet before you can send money.
            </EmptyState>
          ) : (
            <TransferForm accounts={active} />
          )}
        </Card>
        <Card className="overflow-hidden">
          <CardHeader title="Recent transfers" />
          <div className="mt-3">
            {recent.isPending ? (
              <SkeletonRows rows={3} label="Loading recent transfers" />
            ) : recent.error ? (
              <ErrorState error={recent.error} />
            ) : recent.data.items.length === 0 ? (
              <EmptyState icon={<ArrowLeftRight />} title="No transfers yet">
                Transfers you send or receive will appear here.
              </EmptyState>
            ) : (
              <TransactionList transactions={recent.data.items} accounts={accounts.data ?? []} />
            )}
          </div>
        </Card>
      </div>
    </>
  );
}

const schema = z
  .object({
    sourceAccountId: z.string().min(1, 'Choose a wallet.'),
    recipient: z.string().min(1, 'Choose a recipient.'),
    newAccountId: z.string().trim(),
    newName: z.string().trim().max(60, 'Use at most 60 characters.'),
    amount: z.string().trim().min(1, 'Enter an amount.'),
    description: z.string().trim().max(500, 'Use at most 500 characters.'),
  })
  .superRefine(({ sourceAccountId, recipient, newAccountId }, context) => {
    if (recipient !== NEW_RECIPIENT) return;
    if (!isAccountId(newAccountId)) {
      context.addIssue({
        code: 'custom',
        path: ['newAccountId'],
        message: 'Enter the full account ID, such as 1f0c9a52-….',
      });
    } else if (newAccountId.toLowerCase() === sourceAccountId.toLowerCase()) {
      context.addIssue({
        code: 'custom',
        path: ['newAccountId'],
        message: 'Choose a different wallet from the one you are sending from.',
      });
    }
  });
type FormValues = z.infer<typeof schema>;

const EMPTY = { recipient: '', newAccountId: '', newName: '', amount: '', description: '' };

function TransferForm({ accounts }: { accounts: Account[] }) {
  const user = useUser();
  const queryClient = useQueryClient();
  const [keys] = useState(() => createSubmissionKeys());
  const [recipients, setRecipients] = useState(() => loadRecipients(user.id));
  const [review, setReview] = useState<Review | null>(null);
  const [completed, setCompleted] = useState<{ transfer: Transfer; review: Review } | null>(null);

  const { register, control, handleSubmit, formState, setError, reset } = useForm<FormValues>({
    resolver: zodResolver(schema),
    defaultValues: { sourceAccountId: accounts[0]?.id ?? '', ...EMPTY },
  });
  const { errors } = formState;
  const [sourceAccountId, recipient] = useWatch({
    control,
    name: ['sourceAccountId', 'recipient'],
  });
  const source = accounts.find(({ id }) => id === sourceAccountId);
  // A transfer cannot change currency, so only offer wallets that can receive it.
  const own = accounts.filter(
    ({ id, currencyCode }) => id !== sourceAccountId && currencyCode === source?.currencyCode,
  );
  const saved = recipients.filter(
    ({ accountId }) => accountId !== sourceAccountId && !own.some(({ id }) => id === accountId),
  );

  const send = useMutation({
    mutationFn: async ({ request }: Review) => {
      const response = await apiRequest<{ data: { transfer: Transfer } }>('/api/v1/transfers', {
        method: 'POST',
        headers: { 'Idempotency-Key': keys.keyFor(request) },
        body: JSON.stringify(request),
      });
      return response.data.transfer;
    },
    onSuccess: async (transfer, sent) => {
      keys.clear();
      if (sent.saveAs) {
        setRecipients(
          saveRecipient(user.id, { accountId: transfer.destinationAccountId, name: sent.saveAs }),
        );
      }
      setCompleted({ transfer, review: sent });
      setReview(null);
      reset({ sourceAccountId: sent.request.sourceAccountId, ...EMPTY });
      await Promise.all(
        [ACCOUNTS, TRANSACTIONS].map((key) => queryClient.invalidateQueries({ queryKey: [key] })),
      );
    },
  });

  const submit = handleSubmit((values) => {
    if (!source) return;
    const digits = digitsOf(source);
    const problem = amountProblem(values.amount, digits, source.balances?.availableBalanceMinor);
    if (problem) {
      setError('amount', { message: problem }, { shouldFocus: true });
      return;
    }
    const isNew = values.recipient === NEW_RECIPIENT;
    const destinationAccountId = isNew ? values.newAccountId.toLowerCase() : values.recipient;
    const newName = values.newName || undefined;
    const name = isNew
      ? newName
      : (recipients.find(({ accountId }) => accountId === destinationAccountId)?.name ??
        own.find(({ id }) => id === destinationAccountId)?.accountNumber);
    send.reset();
    setCompleted(null);
    setReview({
      request: {
        sourceAccountId: source.id,
        destinationAccountId,
        amountMinor: toMinorUnits(values.amount, digits),
        currencyCode: source.currencyCode,
        description: values.description || 'Wallet transfer',
      },
      recipientName: name ?? 'New recipient',
      from: source.accountNumber,
      digits,
      saveAs: isNew ? values.newName : '',
    });
  });

  if (completed) {
    return (
      <Receipt
        {...completed}
        onAgain={() => {
          setCompleted(null);
        }}
      />
    );
  }

  return (
    <>
      <form
        noValidate
        className="space-y-5 p-5 sm:p-6"
        onSubmit={(event) => {
          void submit(event);
        }}
      >
        <SelectField
          label="From"
          hint={
            source
              ? `${formatMoney(source.balances?.availableBalanceMinor ?? '0', source.currencyCode, digitsOf(source))} available`
              : undefined
          }
          error={errors.sourceAccountId?.message}
          {...register('sourceAccountId')}
        >
          {accounts.map((account) => (
            <option key={account.id} value={account.id}>
              {account.currencyCode} wallet · {account.accountNumber}
            </option>
          ))}
        </SelectField>
        <SelectField label="To" error={errors.recipient?.message} {...register('recipient')}>
          <option value="">Choose a recipient</option>
          {own.length > 0 ? (
            <optgroup label="Your wallets">
              {own.map((account) => (
                <option key={account.id} value={account.id}>
                  {account.accountNumber}
                </option>
              ))}
            </optgroup>
          ) : null}
          {saved.length > 0 ? (
            <optgroup label="Saved on this device">
              {saved.map(({ accountId, name }) => (
                <option key={accountId} value={accountId}>
                  {name}
                </option>
              ))}
            </optgroup>
          ) : null}
          <option value={NEW_RECIPIENT}>Someone new…</option>
        </SelectField>
        {recipient === NEW_RECIPIENT ? (
          <div className="animate-rise space-y-5 rounded-xl bg-canvas p-4">
            <TextField
              label="Their account ID"
              hint="Ask the recipient. It is on their wallet page."
              autoComplete="off"
              spellCheck={false}
              error={errors.newAccountId?.message}
              {...register('newAccountId')}
            />
            <TextField
              label="Name"
              optional
              hint="Saves this recipient on this device."
              autoComplete="off"
              error={errors.newName?.message}
              {...register('newName')}
            />
          </div>
        ) : null}
        <TextField
          label="Amount"
          inputMode="decimal"
          autoComplete="off"
          placeholder={source && digitsOf(source) === 0 ? '0' : '0.00'}
          prefix={source ? (source.currencyCode === 'USD' ? '$' : '') : ''}
          className="tabular h-14! text-xl font-semibold"
          error={errors.amount?.message}
          {...register('amount')}
        />
        <TextField
          label="Note"
          optional
          autoComplete="off"
          placeholder="Wallet transfer"
          error={errors.description?.message}
          {...register('description')}
        />
        <Button type="submit" className="w-full">
          Review transfer
        </Button>
        <p className="flex items-center justify-center gap-2 text-[0.8125rem] text-muted">
          <ShieldCheck className="size-4" aria-hidden="true" />
          Nothing is sent until you confirm.
        </p>
      </form>

      <Dialog
        open={review !== null}
        locked={send.isPending}
        title="Confirm transfer"
        onClose={() => {
          setReview(null);
        }}
      >
        {review ? (
          <div className="mt-5">
            <div className="rounded-2xl bg-canvas px-5 py-6 text-center">
              <p className="text-sm text-muted">You are sending</p>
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
                  ['From', review.from],
                  ['To', review.recipientName],
                  [
                    'Account ID',
                    <Identifier
                      key="to"
                      value={review.request.destinationAccountId}
                      label="account ID"
                    />,
                  ],
                  ['Note', review.request.description],
                ]}
              />
            </div>
            {send.error ? (
              <div className="mt-3">
                <Notice tone="danger" icon={<CircleAlert aria-hidden="true" />}>
                  {errorMessage(send.error)}
                </Notice>
              </div>
            ) : null}
            <div className="mt-5 grid grid-cols-2 gap-3">
              <Button
                variant="secondary"
                disabled={send.isPending}
                onClick={() => {
                  setReview(null);
                }}
              >
                Back
              </Button>
              <Button
                busy={send.isPending}
                onClick={() => {
                  if (!send.isPending) send.mutate(review);
                }}
              >
                {send.isPending ? 'Sending' : send.error ? 'Try again' : 'Send now'}
              </Button>
            </div>
          </div>
        ) : null}
      </Dialog>
    </>
  );
}

function Receipt({
  transfer,
  review,
  onAgain,
}: {
  transfer: Transfer;
  review: Review;
  onAgain: () => void;
}) {
  return (
    <div className="animate-rise p-5 sm:p-6">
      <div role="status" className="flex flex-col items-center pt-4 text-center">
        <span className="grid size-14 place-items-center rounded-full bg-success-soft text-success">
          <CircleCheck className="size-7" aria-hidden="true" />
        </span>
        <h2 className="mt-4 text-xl font-semibold">
          {formatMoney(transfer.amountMinor, transfer.currencyCode, review.digits)}{' '}
          {transfer.status === 'COMPLETED' ? 'sent' : humanize(transfer.status).toLowerCase()}
        </h2>
        <p className="mt-1 text-muted">to {review.recipientName}</p>
      </div>
      <div className="mt-6">
        <DetailList
          items={[
            ['Status', <StatusBadge key="status" status={transfer.status} />],
            [
              'Reference',
              <Identifier key="reference" value={transfer.referenceId} label="reference" />,
            ],
            ['From', review.from],
            ['Note', transfer.description],
          ]}
        />
      </div>
      <div className="mt-5 grid gap-3 sm:grid-cols-2">
        <ButtonLink href={`/transfers/${transfer.id}`} variant="secondary">
          View transfer
        </ButtonLink>
        <Button onClick={onAgain}>Send another</Button>
      </div>
    </div>
  );
}
