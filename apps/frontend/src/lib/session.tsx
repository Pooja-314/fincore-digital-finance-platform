'use client';

import { useQueryClient } from '@tanstack/react-query';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import {
  apiRequest,
  ApiError,
  clearSession,
  hasSession,
  logoutSession,
  saveSession,
  type Tokens,
  type User,
} from './api';
import type { LoginValues, RegisterValues } from './forms';

type SessionState =
  | { status: 'checking' }
  | { status: 'signed-out'; expired: boolean }
  | { status: 'unreachable'; error: unknown }
  | { status: 'signed-in'; user: User };

interface SessionContextValue {
  session: SessionState;
  signIn: (values: LoginValues) => Promise<void>;
  register: (values: RegisterValues) => Promise<void>;
  signOut: () => Promise<void>;
  retry: () => void;
}

export const UNAUTHORIZED_EVENT = 'fincore:unauthorized';
const SessionContext = createContext<SessionContextValue | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const [session, setSession] = useState<SessionState>({ status: 'checking' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    const finish = (next: SessionState) => {
      if (!cancelled) setSession(next);
    };
    if (!hasSession()) {
      finish({ status: 'signed-out', expired: false });
    } else {
      apiRequest<{ data: { user: User } }>('/api/v1/auth/me')
        .then((response) => {
          finish({ status: 'signed-in', user: response.data.user });
        })
        .catch((error: unknown) => {
          // Only a rejected session signs the user out; an outage must not.
          if (error instanceof ApiError && error.status === 401) {
            clearSession();
            finish({ status: 'signed-out', expired: true });
          } else {
            finish({ status: 'unreachable', error });
          }
        });
    }
    return () => {
      cancelled = true;
    };
  }, [attempt]);

  useEffect(() => {
    const expire = () => {
      clearSession();
      queryClient.clear();
      setSession((current) =>
        current.status === 'signed-in' ? { status: 'signed-out', expired: true } : current,
      );
    };
    window.addEventListener(UNAUTHORIZED_EVENT, expire);
    return () => {
      window.removeEventListener(UNAUTHORIZED_EVENT, expire);
    };
  }, [queryClient]);

  const authenticate = useCallback(
    async (path: 'login' | 'register', values: LoginValues | RegisterValues) => {
      clearSession();
      const response = await apiRequest<{ data: { user: User; tokens: Tokens } }>(
        `/api/v1/auth/${path}`,
        { method: 'POST', body: JSON.stringify(values) },
      );
      queryClient.clear();
      saveSession(response.data.tokens);
      setSession({ status: 'signed-in', user: response.data.user });
    },
    [queryClient],
  );

  const value = useMemo<SessionContextValue>(
    () => ({
      session,
      signIn: (values) => authenticate('login', values),
      register: (values) => authenticate('register', values),
      signOut: async () => {
        try {
          await logoutSession();
        } catch {
          // The local session is cleared either way.
        }
        queryClient.clear();
        setSession({ status: 'signed-out', expired: false });
      },
      retry: () => {
        setSession({ status: 'checking' });
        setAttempt((current) => current + 1);
      },
    }),
    [authenticate, queryClient, session],
  );

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionContextValue {
  const value = useContext(SessionContext);
  if (!value) throw new Error('useSession must be used inside SessionProvider');
  return value;
}

/** The signed-in user. Only call this below RequireUser. */
export function useUser(): User {
  const { session } = useSession();
  if (session.status !== 'signed-in') throw new Error('useUser needs a signed-in session');
  return session.user;
}

/** Decides what is shown. The backend checks the role again on every request. */
export const isStaff = (user: User): boolean => user.role !== 'CUSTOMER';
export const canReconcile = (user: User): boolean =>
  user.role === 'ADMIN' || user.role === 'RISK_ANALYST';
export const homePath = (user: User): string => (isStaff(user) ? '/ops' : '/dashboard');
