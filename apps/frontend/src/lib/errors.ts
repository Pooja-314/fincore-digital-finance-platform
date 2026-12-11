import { ApiError } from './api';

const BY_CODE: Record<string, string> = {
  INVALID_CREDENTIALS: 'That email and password do not match.',
  LOGIN_RATE_LIMITED: 'Too many sign-in attempts. Wait 15 minutes and try again.',
  EMAIL_ALREADY_EXISTS: 'An account with this email already exists.',
  IDEMPOTENCY_IN_PROGRESS: 'This request is still being processed. Check again in a minute.',
};

export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code && BY_CODE[error.code]) return BY_CODE[error.code] ?? error.message;
    if (error.status === 401) return 'Your session has expired. Sign in again.';
    if (error.status >= 500) return 'FinCore had a problem. Try again in a moment.';
    return error.message;
  }
  // fetch rejects with a TypeError when the server cannot be reached.
  if (error instanceof TypeError) return 'The FinCore API cannot be reached. Is it running?';
  return error instanceof Error ? error.message : 'Something went wrong. Try again.';
}

export function errorReference(error: unknown): string | undefined {
  return error instanceof ApiError ? error.correlationId : undefined;
}
