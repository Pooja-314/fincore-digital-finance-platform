'use client';

import { useCallback, useEffect, useMemo, useRef, useState, type SyntheticEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  apiRequest,
  ApiError,
  clearSession,
  formatMinorUnits,
  logoutSession,
  saveSession,
  toMinorUnits,
  type Account,
  type Tokens,
  type Transaction,
  type Transfer,
  type User,
} from '@/lib/api';

interface AuthResponse {
  data: { user: User; tokens: Tokens };
}
interface AccountsResponse {
  data: { items: Account[] };
}
interface TransactionsResponse {
  data: { items: Transaction[] };
}
interface AccountResponse {
  data: { account: Account; balances: NonNullable<Account['balances']> };
}
interface DashboardData {
  accounts: Account[];
  transactions: Transaction[];
}

function errorMessage(error: unknown): string {
  if (error instanceof ApiError && error.status === 401)
    return 'Your session has expired. Please sign in again.';
  return error instanceof Error ? error.message : 'Something went wrong. Please try again.';
}

function Dashboard({ user, onLogout }: { user: User; onLogout: () => void }) {
  const queryClient = useQueryClient();
  const [sourceAccountId, setSourceAccountId] = useState('');
  const [destinationAccountId, setDestinationAccountId] = useState('');
  const [amount, setAmount] = useState('');
  const [description, setDescription] = useState('Wallet transfer');
  const [formError, setFormError] = useState('');
  const [completedTransfer, setCompletedTransfer] = useState<Transfer | null>(null);
  const [showTransferReview, setShowTransferReview] = useState(false);
  const idempotencyKey = useRef<string | null>(null);

  const dashboardQuery = useQuery({
    queryKey: ['dashboard', user.id],
    queryFn: async (): Promise<DashboardData> => {
      const [accountList, history] = await Promise.all([
        apiRequest<AccountsResponse>('/api/v1/accounts?limit=100'),
        apiRequest<TransactionsResponse>('/api/v1/transactions?limit=50'),
      ]);
      const accounts = await Promise.all(
        accountList.data.items.map(async (account) => {
          const detail = await apiRequest<AccountResponse>(`/api/v1/accounts/${account.id}`);
          return { ...account, ...detail.data.account, balances: detail.data.balances };
        }),
      );
      return { accounts, transactions: history.data.items };
    },
    retry: false,
  });

  const activeAccounts = useMemo(
    () => dashboardQuery.data?.accounts.filter((account) => account.status === 'ACTIVE') ?? [],
    [dashboardQuery.data?.accounts],
  );

  useEffect(() => {
    if (!sourceAccountId && activeAccounts.length) setSourceAccountId(activeAccounts[0]?.id ?? '');
  }, [activeAccounts, sourceAccountId]);

  const selectedSource = activeAccounts.find((account) => account.id === sourceAccountId);
  const transferMutation = useMutation({
    mutationFn: async (): Promise<Transfer> => {
      if (!selectedSource) throw new Error('Choose an active source wallet.');
      const minorAmount = toMinorUnits(amount, selectedSource.currency?.minorUnits ?? 2);
      const requestKey = idempotencyKey.current ?? crypto.randomUUID();
      idempotencyKey.current = requestKey;
      const response = await apiRequest<{ data: { transfer: Transfer } }>('/api/v1/transfers', {
        method: 'POST',
        headers: { 'Idempotency-Key': requestKey },
        body: JSON.stringify({
          sourceAccountId,
          destinationAccountId: destinationAccountId.trim(),
          amountMinor: minorAmount,
          currencyCode: selectedSource.currencyCode,
          description: description.trim() || 'Wallet transfer',
        }),
      });
      return response.data.transfer;
    },
    onSuccess: async (transfer) => {
      setCompletedTransfer(transfer);
      idempotencyKey.current = null;
      setFormError('');
      setAmount('');
      setShowTransferReview(false);
      await queryClient.invalidateQueries({ queryKey: ['dashboard', user.id] });
    },
  });

  const submitTransfer = (event: SyntheticEvent<HTMLFormElement>) => {
    event.preventDefault();
    setFormError('');
    setCompletedTransfer(null);
    if (!sourceAccountId) {
      setFormError('No active wallet is available to send from.');
      return;
    }
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        destinationAccountId.trim(),
      )
    ) {
      setFormError('Enter the recipient account ID as a valid UUID.');
      return;
    }
    try {
      toMinorUnits(amount, selectedSource?.currency?.minorUnits ?? 2);
    } catch (error) {
      setFormError(errorMessage(error));
      return;
    }
    setShowTransferReview(true);
  };

  const retrySession =
    dashboardQuery.error instanceof ApiError && dashboardQuery.error.status === 401;
  useEffect(() => {
    if (retrySession) onLogout();
  }, [onLogout, retrySession]);

  return (
    <main className="shell">
      <header className="topbar">
        <a className="brand" href="#overview" aria-label="FinCore home">
          <span className="brand-mark">F</span>
          <span>
            FinCore<span className="brand-dot">.</span>
          </span>
        </a>
        <div className="user-menu">
          <span className="user-avatar" aria-hidden="true">
            {(user.customer?.fullName ?? user.email).slice(0, 1).toUpperCase()}
          </span>
          <span className="user-name">{user.customer?.fullName ?? user.email}</span>
          <button className="text-button" onClick={onLogout}>
            Sign out
          </button>
        </div>
      </header>

      <section className="notice" role="note">
        <span className="notice-icon" aria-hidden="true">
          i
        </span>
        <span>
          <strong>Simulation environment</strong> — This wallet uses synthetic data. No real money
          moves.
        </span>
      </section>

      <section className="welcome-row" id="overview">
        <div>
          <p className="eyebrow">YOUR FINANCIAL OVERVIEW</p>
          <h1>Good to see you, {(user.customer?.fullName ?? 'there').split(' ')[0]}</h1>
          <p className="muted">Here’s what’s happening with your wallets today.</p>
        </div>
        <button
          className="button button-quiet"
          onClick={() => {
            void dashboardQuery.refetch();
          }}
          disabled={dashboardQuery.isFetching}
        >
          {dashboardQuery.isFetching ? 'Refreshing…' : '↻  Refresh'}
        </button>
      </section>

      {dashboardQuery.isLoading ? (
        <div className="loading-card" role="status">
          <span className="spinner" /> Loading your wallets and activity…
        </div>
      ) : null}
      {dashboardQuery.error ? (
        <div className="error-banner" role="alert">
          <strong>Couldn’t load your account.</strong>
          <span>{errorMessage(dashboardQuery.error)}</span>
          <button
            className="button button-quiet"
            onClick={() => {
              void dashboardQuery.refetch();
            }}
          >
            Try again
          </button>
        </div>
      ) : null}

      {dashboardQuery.data ? (
        <>
          <section className="section-block">
            <div className="section-heading">
              <div>
                <h2>Your wallets</h2>
                <p className="muted">Balances are shown in each wallet’s currency.</p>
              </div>
              <span className="count-pill">
                {dashboardQuery.data.accounts.length}{' '}
                {dashboardQuery.data.accounts.length === 1 ? 'wallet' : 'wallets'}
              </span>
            </div>
            {dashboardQuery.data.accounts.length === 0 ? (
              <div className="empty-state">No wallets are linked to your profile yet.</div>
            ) : (
              <div className="wallet-grid">
                {dashboardQuery.data.accounts.map((account, index) => {
                  const digits = account.currency?.minorUnits ?? 2;
                  const color = ['mint', 'lavender', 'peach'][index % 3];
                  return (
                    <article className={`wallet-card ${color ?? 'mint'}`} key={account.id}>
                      <div className="wallet-card-top">
                        <span className="wallet-icon" aria-hidden="true">
                          ◈
                        </span>
                        <span className={`status-chip ${account.status.toLowerCase()}`}>
                          {account.status.toLowerCase()}
                        </span>
                      </div>
                      <p className="wallet-label">
                        {account.accountType.replaceAll('_', ' ')} wallet
                      </p>
                      <p className="balance">
                        {formatMinorUnits(
                          account.balances?.availableBalanceMinor ?? '0',
                          account.currencyCode,
                          digits,
                        )}
                      </p>
                      <p className="wallet-sub">Available balance · {account.accountNumber}</p>
                      <details className="account-id">
                        <summary>Account details</summary>
                        <code>{account.id}</code>
                      </details>
                    </article>
                  );
                })}
              </div>
            )}
          </section>

          <div className="content-grid">
            <section className="panel">
              <div className="section-heading">
                <div>
                  <h2>Send a transfer</h2>
                  <p className="muted">Transfers are processed immediately in this simulation.</p>
                </div>
                <span className="panel-icon" aria-hidden="true">
                  ↗
                </span>
              </div>
              <form className="transfer-form" onSubmit={submitTransfer} noValidate>
                <label>
                  From wallet
                  <select
                    value={sourceAccountId}
                    onChange={(event) => {
                      idempotencyKey.current = null;
                      transferMutation.reset();
                      setSourceAccountId(event.target.value);
                    }}
                    required
                  >
                    <option value="">Choose a wallet</option>
                    {activeAccounts.map((account) => (
                      <option value={account.id} key={account.id}>
                        {account.accountType.replaceAll('_', ' ')} · {account.accountNumber} ·{' '}
                        {account.currencyCode}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Recipient account ID
                  <input
                    autoComplete="off"
                    inputMode="text"
                    placeholder="Paste the recipient’s account UUID"
                    value={destinationAccountId}
                    onChange={(event) => {
                      idempotencyKey.current = null;
                      transferMutation.reset();
                      setDestinationAccountId(event.target.value);
                    }}
                    required
                    aria-describedby="recipient-help"
                  />
                  <span id="recipient-help" className="field-help">
                    Use the account ID shared by the recipient.
                  </span>
                </label>
                <label>
                  Amount
                  {selectedSource ? (
                    <span className="input-currency">{selectedSource.currencyCode}</span>
                  ) : null}
                  <input
                    className="amount-input"
                    type="text"
                    inputMode="decimal"
                    placeholder={selectedSource?.currency?.minorUnits === 0 ? '0' : '0.00'}
                    value={amount}
                    onChange={(event) => {
                      idempotencyKey.current = null;
                      transferMutation.reset();
                      setAmount(event.target.value);
                    }}
                    required
                    aria-describedby="amount-help"
                  />
                  <span id="amount-help" className="field-help">
                    Available:{' '}
                    {selectedSource?.balances
                      ? formatMinorUnits(
                          selectedSource.balances.availableBalanceMinor,
                          selectedSource.currencyCode,
                          selectedSource.currency?.minorUnits ?? 2,
                        )
                      : '—'}
                  </span>
                </label>
                <label>
                  Note <span className="optional">Optional</span>
                  <input
                    maxLength={500}
                    value={description}
                    onChange={(event) => {
                      idempotencyKey.current = null;
                      transferMutation.reset();
                      setDescription(event.target.value);
                    }}
                  />
                </label>
                {formError ? (
                  <div className="inline-error" role="alert">
                    {formError}
                  </div>
                ) : null}
                <button
                  className="button button-primary button-full"
                  type="submit"
                  disabled={transferMutation.isPending || activeAccounts.length === 0}
                >
                  Review transfer →
                </button>
                <p className="form-footnote">
                  You’ll see the final status as soon as the transfer completes.
                </p>
              </form>
              {completedTransfer ? (
                <div className="success-card" role="status">
                  <div className="success-heading">
                    <span className="success-check">✓</span>
                    <strong>Transfer {completedTransfer.status.toLowerCase()}</strong>
                    <span className="status-chip completed">
                      {completedTransfer.status.toLowerCase()}
                    </span>
                  </div>
                  <p>
                    {formatMinorUnits(
                      completedTransfer.amountMinor,
                      completedTransfer.currencyCode,
                      selectedSource?.currency?.minorUnits ?? 2,
                    )}{' '}
                    · {completedTransfer.referenceId}
                  </p>
                  <small>Transfer ID: {completedTransfer.id}</small>
                </div>
              ) : null}
              {showTransferReview && selectedSource ? (
                <div className="dialog-backdrop">
                  <section
                    className="review-dialog"
                    role="dialog"
                    aria-modal="true"
                    aria-labelledby="transfer-review-title"
                  >
                    <p className="eyebrow">CONFIRM TRANSFER</p>
                    <h3 id="transfer-review-title">Review before you send</h3>
                    <p className="muted">This simulated transfer will be submitted immediately.</p>
                    <dl className="review-details">
                      <div>
                        <dt>Amount</dt>
                        <dd>
                          {formatMinorUnits(
                            toMinorUnits(amount, selectedSource.currency?.minorUnits ?? 2),
                            selectedSource.currencyCode,
                            selectedSource.currency?.minorUnits ?? 2,
                          )}
                        </dd>
                      </div>
                      <div>
                        <dt>From</dt>
                        <dd>{selectedSource.accountNumber}</dd>
                      </div>
                      <div>
                        <dt>To account</dt>
                        <dd className="review-id">{destinationAccountId.trim()}</dd>
                      </div>
                      <div>
                        <dt>Note</dt>
                        <dd>{description.trim() || 'Wallet transfer'}</dd>
                      </div>
                    </dl>
                    {transferMutation.error ? (
                      <div className="inline-error" role="alert">
                        {errorMessage(transferMutation.error)}
                      </div>
                    ) : null}
                    <div className="review-actions">
                      <button
                        className="button button-quiet"
                        type="button"
                        onClick={() => {
                          setShowTransferReview(false);
                        }}
                        disabled={transferMutation.isPending}
                      >
                        Edit
                      </button>
                      <button
                        className="button button-primary"
                        type="button"
                        onClick={() => {
                          transferMutation.mutate();
                        }}
                        disabled={transferMutation.isPending}
                      >
                        {transferMutation.isPending ? (
                          <>
                            <span className="spinner spinner-light" /> Sending…
                          </>
                        ) : (
                          'Confirm and send'
                        )}
                      </button>
                    </div>
                  </section>
                </div>
              ) : null}
            </section>

            <section className="panel activity-panel">
              <div className="section-heading">
                <div>
                  <h2>Recent activity</h2>
                  <p className="muted">Your latest posted wallet transactions.</p>
                </div>
                <span className="panel-icon" aria-hidden="true">
                  ↕
                </span>
              </div>
              {dashboardQuery.data.transactions.length === 0 ? (
                <div className="empty-state">No transactions to show yet.</div>
              ) : (
                <div className="transaction-list">
                  {dashboardQuery.data.transactions.map((transaction) => {
                    const entry = transaction.entries[0];
                    const account = dashboardQuery.data.accounts.find(
                      (item) => item.id === entry?.accountId,
                    );
                    const digits = account?.currency?.minorUnits ?? 2;
                    return (
                      <article className="transaction-row" key={transaction.id}>
                        <span
                          className={`transaction-icon ${transaction.journalType.toLowerCase()}`}
                          aria-hidden="true"
                        >
                          {transaction.journalType === 'TRANSFER' ? '⇄' : '↗'}
                        </span>
                        <div className="transaction-main">
                          <strong>
                            {transaction.description ||
                              transaction.journalType.replaceAll('_', ' ')}
                          </strong>
                          <span>
                            {transaction.referenceId} ·{' '}
                            {new Date(
                              transaction.postedAt ?? transaction.createdAt,
                            ).toLocaleString()}
                          </span>
                          <span className="transaction-meta">
                            {transaction.journalType.replaceAll('_', ' ')} ·{' '}
                            {transaction.status.toLowerCase()}
                          </span>
                        </div>
                        {entry ? (
                          <span
                            className={`transaction-amount ${entry.direction === 'DEBIT' ? 'debit' : 'credit'}`}
                          >
                            {entry.direction === 'DEBIT' ? '−' : '+'}
                            {formatMinorUnits(entry.amountMinor, entry.currencyCode, digits)}
                          </span>
                        ) : null}
                      </article>
                    );
                  })}
                </div>
              )}
              {dashboardQuery.data.transactions.length >= 50 ? (
                <p className="field-help history-note">Showing the latest 50 transactions.</p>
              ) : null}
            </section>
          </div>
        </>
      ) : null}
      <footer className="footer">
        <span>FinCore · Synthetic finance platform</span>
        <span>Balances are calculated from the ledger.</span>
      </footer>
    </main>
  );
}

export default function HomePage() {
  const [user, setUser] = useState<User | null>(null);
  const [checkingSession, setCheckingSession] = useState(true);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [loginError, setLoginError] = useState('');
  const [loggingIn, setLoggingIn] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [sessionKey, setSessionKey] = useState(0);

  const signOut = useCallback(async () => {
    try {
      await logoutSession();
    } catch {
      clearSession();
    }
    clearSession();
    setUser(null);
    setSessionKey((key) => key + 1);
  }, []);

  useEffect(() => {
    let cancelled = false;
    apiRequest<{ data: { user: User } }>('/api/v1/auth/me')
      .then((response) => {
        if (!cancelled) setUser(response.data.user);
      })
      .catch(() => {
        clearSession();
      })
      .finally(() => {
        if (!cancelled) setCheckingSession(false);
      });
    return () => {
      cancelled = true;
    };
  }, [sessionKey]);

  const submitLogin = async (event: SyntheticEvent<HTMLFormElement>) => {
    event.preventDefault();
    setLoginError('');
    setLoggingIn(true);
    try {
      const response = await apiRequest<AuthResponse>('/api/v1/auth/login', {
        method: 'POST',
        body: JSON.stringify({ email: email.trim(), password }),
      });
      saveSession(response.data.tokens);
      setUser(response.data.user);
      setPassword('');
    } catch (error) {
      setLoginError(errorMessage(error));
    } finally {
      setLoggingIn(false);
    }
  };

  if (checkingSession)
    return (
      <main className="auth-shell">
        <div className="loading-card" role="status">
          <span className="spinner" /> Checking your session…
        </div>
      </main>
    );
  if (user)
    return (
      <Dashboard
        key={`${user.id}-${String(sessionKey)}`}
        user={user}
        onLogout={() => {
          void signOut();
        }}
      />
    );

  return (
    <main className="auth-shell">
      <section className="auth-card">
        <a className="brand auth-brand" href="#login">
          <span className="brand-mark">F</span>
          <span>
            FinCore<span className="brand-dot">.</span>
          </span>
        </a>
        <div className="auth-intro">
          <p className="eyebrow">YOUR WALLET, IN ONE PLACE</p>
          <h1>Welcome back</h1>
          <p className="muted">Sign in to view your wallets and activity.</p>
        </div>
        <div className="notice auth-notice" role="note">
          <span className="notice-icon" aria-hidden="true">
            i
          </span>
          <span>
            <strong>Synthetic data only.</strong> This demo does not move real money.
          </span>
        </div>
        <form
          className="transfer-form login-form"
          onSubmit={(event) => {
            void submitLogin(event);
          }}
        >
          <label>
            Email address
            <input
              type="email"
              autoComplete="username"
              value={email}
              onChange={(event) => {
                setEmail(event.target.value);
              }}
              required
            />
          </label>
          <label>
            Password
            <div className="password-wrap">
              <input
                type={showPassword ? 'text' : 'password'}
                autoComplete="current-password"
                value={password}
                onChange={(event) => {
                  setPassword(event.target.value);
                }}
                required
              />
              <button
                className="show-password"
                type="button"
                onClick={() => {
                  setShowPassword((value) => !value);
                }}
              >
                {showPassword ? 'Hide' : 'Show'}
              </button>
            </div>
          </label>
          {loginError ? (
            <div className="inline-error" role="alert">
              {loginError}
            </div>
          ) : null}
          <button className="button button-primary button-full" type="submit" disabled={loggingIn}>
            {loggingIn ? (
              <>
                <span className="spinner spinner-light" /> Signing in…
              </>
            ) : (
              'Sign in  →'
            )}
          </button>
        </form>
        <p className="auth-help">
          Use the customer credentials configured for your FinCore backend.
        </p>
      </section>
      <p className="auth-footer">FinCore · Simulated finance, built for clarity</p>
    </main>
  );
}
