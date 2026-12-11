'use client';

import type { ReactNode } from 'react';
import { CustomerShell } from '@/components/customer-shell';
import { RequireUser } from '@/components/require-user';

export default function CustomerLayout({ children }: { children: ReactNode }) {
  return (
    <RequireUser area="customer">
      <CustomerShell>{children}</CustomerShell>
    </RequireUser>
  );
}
