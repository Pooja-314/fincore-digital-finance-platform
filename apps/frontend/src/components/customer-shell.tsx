'use client';

import clsx from 'clsx';
import {
  ArrowLeftRight,
  Bot,
  CreditCard,
  LayoutDashboard,
  LogOut,
  ReceiptText,
  Wallet,
} from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import type { ReactNode } from 'react';
import { useSession, useUser } from '@/lib/session';
import { Disclaimer, Logo } from './brand';

const NAV = [
  { href: '/dashboard', label: 'Overview', icon: LayoutDashboard },
  { href: '/accounts', label: 'Wallets', icon: Wallet },
  { href: '/transfers', label: 'Transfers', icon: ArrowLeftRight },
  { href: '/payments', label: 'Deposits', icon: CreditCard },
  { href: '/transactions', label: 'Activity', icon: ReceiptText },
  { href: '/assistant', label: 'Assistant', icon: Bot },
];

export function CustomerShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const user = useUser();
  const { signOut } = useSession();
  const name = user.customer?.fullName ?? user.email;
  const isCurrent = (href: string) => pathname === href || pathname.startsWith(`${href}/`);
  const leave = () => {
    void signOut();
  };

  return (
    <div className="min-h-dvh md:pl-20 lg:pl-64">
      <a
        href="#main"
        className="sr-only z-50 rounded-lg bg-white px-4 py-2 focus:not-sr-only focus:fixed focus:top-3 focus:left-3"
      >
        Skip to content
      </a>

      <aside className="fixed inset-y-0 left-0 z-20 hidden w-20 flex-col bg-navy px-4 py-6 md:flex lg:w-64">
        <Link href="/dashboard" className="flex px-2 outline-offset-4">
          <Logo inverted compact />
        </Link>
        <nav aria-label="Main" className="mt-10 space-y-1">
          {NAV.map(({ href, label, icon: Icon }) => (
            <Link
              key={href}
              href={href}
              aria-current={isCurrent(href) ? 'page' : undefined}
              title={label}
              className={clsx(
                'flex h-11 items-center gap-3 rounded-xl px-3.5 text-[0.9375rem] font-medium transition-colors',
                isCurrent(href)
                  ? 'bg-brand text-white'
                  : 'text-white/65 hover:bg-white/6 hover:text-white',
              )}
            >
              <Icon className="size-5 shrink-0" aria-hidden="true" />
              <span className="max-lg:sr-only">{label}</span>
            </Link>
          ))}
        </nav>
        <div className="mt-auto border-t border-white/10 pt-4">
          <div className="flex items-center gap-3 px-1 max-lg:hidden">
            <Avatar name={name} />
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium text-white">{name}</p>
              <p className="truncate text-xs text-white/60">{user.email}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={leave}
            title="Sign out"
            className="mt-3 flex h-11 w-full items-center gap-3 rounded-xl px-3.5 text-[0.9375rem] font-medium text-white/65 transition-colors hover:bg-white/6 hover:text-white"
          >
            <LogOut className="size-5 shrink-0" aria-hidden="true" />
            <span className="max-lg:sr-only">Sign out</span>
          </button>
        </div>
      </aside>

      <header className="sticky top-0 z-20 flex h-16 items-center justify-between bg-navy px-5 md:hidden">
        <Link href="/dashboard" className="flex">
          <Logo inverted />
        </Link>
        <button
          type="button"
          aria-label="Sign out"
          onClick={leave}
          className="grid size-10 place-items-center rounded-xl text-white/75 hover:bg-white/8"
        >
          <LogOut className="size-5" aria-hidden="true" />
        </button>
      </header>

      <div className="mx-auto flex min-h-[calc(100dvh-4rem)] max-w-[76rem] flex-col px-4 pt-6 pb-28 sm:px-8 md:min-h-dvh md:pt-10 md:pb-8">
        <main id="main" className="flex-1">
          {children}
        </main>
        <Disclaimer className="mt-12 border-t border-line pt-5" />
      </div>

      <nav
        aria-label="Main"
        className="fixed inset-x-0 bottom-0 z-20 grid grid-cols-6 border-t border-line bg-white pb-[env(safe-area-inset-bottom)] md:hidden"
      >
        {NAV.map(({ href, label, icon: Icon }) => (
          <Link
            key={href}
            href={href}
            aria-current={isCurrent(href) ? 'page' : undefined}
            className={clsx(
              'flex h-16 flex-col items-center justify-center gap-1 text-[0.6875rem] font-medium',
              isCurrent(href) ? 'text-brand' : 'text-muted',
            )}
          >
            <Icon className="size-5" aria-hidden="true" />
            {label}
          </Link>
        ))}
      </nav>
    </div>
  );
}

export function Avatar({ name }: { name: string }) {
  const initials = name
    .split(/[\s.@]+/)
    .map((part) => part.charAt(0).toUpperCase())
    .join('');
  return (
    <span
      aria-hidden="true"
      className="grid size-9 shrink-0 place-items-center rounded-full bg-white/10 text-xs font-semibold text-teal-200"
    >
      {initials.length > 2
        ? `${initials.charAt(0)}${initials.charAt(initials.length - 1)}`
        : initials}
    </span>
  );
}
