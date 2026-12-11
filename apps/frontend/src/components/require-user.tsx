'use client';

import { ShieldX } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useEffect, type ReactNode } from 'react';
import { homePath, isStaff, useSession } from '@/lib/session';
import { LogoMark } from './brand';
import { Button, ButtonLink } from './ui/button';
import { EmptyState, ErrorState } from './ui/feedback';

/**
 * Keeps people out of screens that are not theirs. This is for convenience: the backend
 * checks the session and role on every request, whatever this shows.
 */
export function RequireUser({
  area,
  children,
}: {
  area: 'customer' | 'staff';
  children: ReactNode;
}) {
  const router = useRouter();
  const { session, signOut, retry } = useSession();
  const user = session.status === 'signed-in' ? session.user : null;
  const signedOut = session.status === 'signed-out';
  const staffOnCustomerPage = user !== null && isStaff(user) && area === 'customer';

  useEffect(() => {
    if (signedOut) router.replace('/login');
    if (staffOnCustomerPage) router.replace('/ops');
  }, [router, signedOut, staffOnCustomerPage]);

  if (session.status === 'unreachable') {
    return (
      <main className="grid min-h-dvh place-items-center">
        <ErrorState error={session.error} onRetry={retry} />
      </main>
    );
  }
  if (!user || staffOnCustomerPage) return <Splash />;
  if (area === 'staff' && !isStaff(user)) {
    return (
      <main className="grid min-h-dvh place-items-center">
        <EmptyState
          icon={<ShieldX />}
          title="This area is for FinCore staff"
          action={
            <div className="flex gap-2.5">
              <ButtonLink href={homePath(user)}>Go to my wallet</ButtonLink>
              <Button
                variant="secondary"
                onClick={() => {
                  void signOut();
                }}
              >
                Sign out
              </Button>
            </div>
          }
        >
          Your account does not have access to the operations console.
        </EmptyState>
      </main>
    );
  }
  return children;
}

export function Splash() {
  return (
    <main className="grid min-h-dvh place-items-center">
      <div role="status">
        <LogoMark className="size-12 animate-pulse" />
        <span className="sr-only">Loading FinCore</span>
      </div>
    </main>
  );
}
