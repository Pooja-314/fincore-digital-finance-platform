export interface Tokens {
  accessToken: string;
  tokenType: 'Bearer';
  expiresInSeconds: number;
  refreshToken: string;
  refreshExpiresAt: string;
}

export interface User {
  id: string;
  email: string;
  role: string;
  customerId: string | null;
  isActive: boolean;
  createdAt: string;
  customer?: { fullName: string };
}

export interface Account {
  id: string;
  accountNumber: string;
  accountType: string;
  currencyCode: string;
  status: 'ACTIVE' | 'FROZEN' | 'CLOSED';
  currency?: { code: string; name: string; minorUnits: number };
  balances?: {
    ledgerBalanceMinor: string;
    activeHoldsMinor: string;
    availableBalanceMinor: string;
  };
}

export interface Transaction {
  id: string;
  referenceId: string;
  journalType: string;
  status: string;
  description: string;
  postedAt: string | null;
  createdAt: string;
  entries: {
    accountId: string;
    direction: 'DEBIT' | 'CREDIT';
    amountMinor: string;
    currencyCode: string;
  }[];
}

export interface Transfer {
  id: string;
  referenceId: string;
  sourceAccountId: string;
  destinationAccountId: string;
  amountMinor: string;
  currencyCode: string;
  status: string;
  journalId: string;
  reversalJournalId: string | null;
  description: string;
  correlationId: string;
  createdAt: string;
}

interface Session {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
}

const SESSION_KEY = 'fincore.customer.session.v1';
const API_BASE = (process.env.NEXT_PUBLIC_FINCORE_API_URL ?? 'http://localhost:4000').replace(
  /\/$/,
  '',
);
let refreshInFlight: Promise<Session | null> | null = null;

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly correlationId?: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export function saveSession(tokens: Tokens): void {
  if (typeof window === 'undefined') return;
  const session: Session = {
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken,
    expiresAt: Date.now() + tokens.expiresInSeconds * 1000,
  };
  window.sessionStorage.setItem(SESSION_KEY, JSON.stringify(session));
}

export function clearSession(): void {
  if (typeof window !== 'undefined') window.sessionStorage.removeItem(SESSION_KEY);
}

export async function logoutSession(): Promise<void> {
  let session = readSession();
  if (session && session.expiresAt <= Date.now() + 5000) {
    session = await refreshSessionOnce(session);
  }
  try {
    if (session) {
      await fetch(`${API_BASE}/api/v1/auth/logout`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken: session.refreshToken }),
      });
    }
  } finally {
    clearSession();
  }
}

function readSession(): Session | null {
  if (typeof window === 'undefined') return null;
  const raw = window.sessionStorage.getItem(SESSION_KEY);
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (
      typeof value === 'object' &&
      value !== null &&
      'accessToken' in value &&
      typeof value.accessToken === 'string' &&
      'refreshToken' in value &&
      typeof value.refreshToken === 'string' &&
      'expiresAt' in value &&
      typeof value.expiresAt === 'number'
    )
      return value as Session;
  } catch {
    clearSession();
  }
  return null;
}

async function refreshSession(session: Session): Promise<Session | null> {
  const response = await fetch(`${API_BASE}/api/v1/auth/refresh`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ refreshToken: session.refreshToken }),
  });
  if (!response.ok) return null;
  const payload = (await response.json()) as { data: { tokens: Tokens } };
  saveSession(payload.data.tokens);
  return readSession();
}

async function refreshSessionOnce(session: Session): Promise<Session | null> {
  const latest = readSession();
  if (!latest) return null;
  // Another request may already have rotated this refresh token. Reuse the newer
  // session instead of presenting the old token again and triggering reuse detection.
  if (latest.refreshToken !== session.refreshToken) return latest;
  if (refreshInFlight) return refreshInFlight;

  const pending = refreshSession(session);
  refreshInFlight = pending;
  try {
    return await pending;
  } finally {
    if (refreshInFlight === pending) refreshInFlight = null;
  }
}

async function parseResponse<T>(response: Response): Promise<T> {
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const body = payload as {
      error?: { message?: string; code?: string; correlationId?: string };
    } | null;
    throw new ApiError(
      body?.error?.message ?? `Request failed (${String(response.status)})`,
      response.status,
      body?.error?.code,
      body?.error?.correlationId,
    );
  }
  return payload as T;
}

export async function apiRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  let session = readSession();
  const makeRequest = (token: string | undefined) => {
    const headers = new Headers(init.headers);
    if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
    if (token) headers.set('Authorization', `Bearer ${token}`);
    return fetch(`${API_BASE}${path}`, { ...init, headers, cache: 'no-store' });
  };

  if (session && session.expiresAt <= Date.now() + 5000) {
    session = await refreshSessionOnce(session);
    if (!session) clearSession();
  }

  let response = await makeRequest(session?.accessToken);
  if (response.status === 401 && session) {
    session = await refreshSessionOnce(session);
    if (session) response = await makeRequest(session.accessToken);
    else clearSession();
  }
  return parseResponse<T>(response);
}

export function toMinorUnits(amount: string, minorUnits: number): string {
  const normalized = amount.trim();
  const match = /^(\d+)(?:\.(\d*))?$/.exec(normalized);
  if (!match || Number(match[1]) <= 0) throw new Error('Enter an amount greater than zero.');
  const fraction = match[2] ?? '';
  if (fraction.length > minorUnits) {
    throw new Error(`This currency accepts at most ${String(minorUnits)} decimal places.`);
  }
  const whole = match[1];
  if (whole === undefined || !/[1-9]/.test(`${whole}${fraction}`)) {
    throw new Error('Enter an amount greater than zero.');
  }
  const minor = `${whole}${fraction.padEnd(minorUnits, '0')}`.replace(/^0+/, '');
  if (!/^[1-9]\d{0,17}$/.test(minor)) throw new Error('Amount is outside the supported range.');
  return minor;
}

export function formatMinorUnits(amount: string, currencyCode: string, minorUnits: number): string {
  const value = BigInt(amount);
  const divisor = 10n ** BigInt(minorUnits);
  const whole = value / divisor;
  const fraction = (value % divisor).toString().padStart(minorUnits, '0');
  return `${currencyCode} ${whole.toLocaleString()}${minorUnits > 0 ? `.${fraction}` : ''}`;
}
