'use client';

import clsx from 'clsx';
import { LogOut } from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import type { ReactNode } from 'react';
import { humanize } from '@/lib/format';
import { canReconcile, useSession, useUser } from '@/lib/session';
import { Disclaimer, Logo } from './brand';
import { Avatar } from './customer-shell';

export function OpsShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const user = useUser();
  const { signOut } = useSession();
  const tabs = [
    { href: '/ops', label: 'Overview' },
    ...(canReconcile(user) ? [{ href: '/ops/reconciliation', label: 'Reconciliation' }] : []),
    { href: '/ops/activity', label: 'Activity' },
    { href: '/ops/notifications', label: 'Notifications' },
    { href: '/ops/assistant', label: 'Assistant' },
  ];
  const isCurrent = (href: string) =>
    href === '/ops' ? pathname === href : pathname.startsWith(href);

  return (
    <div className="flex min-h-dvh flex-col">
      <a
        href="#main"
        className="sr-only z-50 rounded-lg bg-white px-4 py-2 focus:not-sr-only focus:fixed focus:top-3 focus:left-3"
      >
        Skip to content
      </a>
      <header className="sticky top-0 z-20 bg-navy">
        <div className="mx-auto flex h-16 max-w-[88rem] items-center gap-4 px-5 sm:px-8">
          <Link href="/ops" className="flex">
            <Logo inverted />
          </Link>
          <span className="rounded-md bg-accent/15 px-2 py-0.5 text-[0.8125rem] font-medium text-teal-300">
            Operations
          </span>
          <div className="ml-auto flex items-center gap-3">
            <div className="text-right max-sm:hidden">
              <p className="text-sm leading-tight font-medium text-white">{humanize(user.role)}</p>
              <p className="text-xs text-white/60">{user.email}</p>
            </div>
            <span className="max-sm:hidden">
              <Avatar name={humanize(user.role)} />
            </span>
            <button
              type="button"
              aria-label="Sign out"
              title="Sign out"
              onClick={() => {
                void signOut();
              }}
              className="grid size-10 place-items-center rounded-xl text-white/75 transition-colors hover:bg-white/8 hover:text-white"
            >
              <LogOut className="size-5" aria-hidden="true" />
            </button>
          </div>
        </div>
        <nav
          aria-label="Main"
          className="border-t border-white/8 [scrollbar-width:none] overflow-x-auto"
        >
          <div className="mx-auto flex max-w-[88rem] gap-5 px-5 sm:gap-7 sm:px-8">
            {tabs.map(({ href, label }) => (
              <Link
                key={href}
                href={href}
                aria-current={isCurrent(href) ? 'page' : undefined}
                className={clsx(
                  'flex h-12 items-center border-b-2 text-sm font-medium whitespace-nowrap transition-colors outline-offset-[-2px]',
                  isCurrent(href)
                    ? 'border-accent text-white'
                    : 'border-transparent text-white/65 hover:text-white',
                )}
              >
                {label}
              </Link>
            ))}
          </div>
        </nav>
      </header>
      <div className="mx-auto flex w-full max-w-[88rem] flex-1 flex-col px-4 pt-6 pb-8 sm:px-8 sm:pt-9">
        <main id="main" className="flex-1">
          {children}
        </main>
        <Disclaimer className="mt-12 border-t border-line pt-5" />
      </div>
    </div>
  );
}
