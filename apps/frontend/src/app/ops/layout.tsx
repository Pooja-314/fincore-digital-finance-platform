'use client';

import type { ReactNode } from 'react';
import { OpsShell } from '@/components/ops-shell';
import { RequireUser } from '@/components/require-user';

export default function OpsLayout({ children }: { children: ReactNode }) {
  return (
    <RequireUser area="staff">
      <OpsShell>{children}</OpsShell>
    </RequireUser>
  );
}
