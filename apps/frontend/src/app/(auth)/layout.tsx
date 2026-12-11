'use client';

import { ArrowLeftRight, BookOpenCheck, ShieldCheck } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useEffect, type ReactNode } from 'react';
import { Disclaimer, Logo } from '@/components/brand';
import { Splash } from '@/components/require-user';
import { homePath, useSession } from '@/lib/session';

const POINTS = [
  {
    icon: BookOpenCheck,
    title: 'Every balance comes from the ledger',
    text: 'Double-entry journals that must balance before they post.',
  },
  {
    icon: ArrowLeftRight,
    title: 'Retries never pay twice',
    text: 'Each transfer carries a key, so a repeat returns the original.',
  },
  {
    icon: ShieldCheck,
    title: 'Access checked on every request',
    text: 'You only ever see the wallets that belong to you.',
  },
];

export default function AuthLayout({ children }: { children: ReactNode }) {
  const router = useRouter();
  const { session } = useSession();
  const destination = session.status === 'signed-in' ? homePath(session.user) : null;

  useEffect(() => {
    if (destination) router.replace(destination);
  }, [destination, router]);

  if (session.status === 'checking' || destination) return <Splash />;

  return (
    <div className="grid min-h-dvh lg:grid-cols-[minmax(0,1.05fr)_minmax(0,1fr)]">
      <aside className="relative hidden overflow-hidden bg-navy p-12 text-white lg:flex lg:flex-col lg:justify-between xl:p-16">
        <LedgerPattern />
        <div className="relative">
          <Logo inverted />
        </div>
        <div className="relative max-w-lg">
          <p className="text-[2.75rem] leading-[1.08] font-semibold tracking-[-0.035em] xl:text-[3.25rem]">
            Money movement you can account for.
          </p>
          <ul className="mt-12 space-y-6">
            {POINTS.map(({ icon: Icon, title, text }) => (
              <li key={title} className="flex gap-4">
                <span
                  aria-hidden="true"
                  className="grid size-10 shrink-0 place-items-center rounded-xl bg-white/8 text-teal-300"
                >
                  <Icon className="size-5" />
                </span>
                <div>
                  <p className="font-medium">{title}</p>
                  <p className="mt-0.5 text-sm text-white/65">{text}</p>
                </div>
              </li>
            ))}
          </ul>
        </div>
        <Disclaimer className="relative max-w-md text-white/65!" />
      </aside>
      <main className="flex flex-col px-6 py-8 sm:px-10">
        <div className="lg:hidden">
          <Logo />
        </div>
        <div className="mx-auto flex w-full max-w-[25rem] flex-1 flex-col justify-center py-12">
          {children}
        </div>
        <Disclaimer className="mx-auto max-w-[25rem] text-center lg:hidden" />
      </main>
    </div>
  );
}

/** Ruled lines that echo a ledger's two columns. */
function LedgerPattern() {
  return (
    <svg
      aria-hidden="true"
      className="absolute inset-0 size-full text-white/[0.045]"
      preserveAspectRatio="none"
    >
      <defs>
        <pattern id="ledger" width="100%" height="56" patternUnits="userSpaceOnUse">
          <path d="M0 55.5h3000" stroke="currentColor" />
        </pattern>
      </defs>
      <rect width="100%" height="100%" fill="url(#ledger)" />
      <path d="M0 0" />
      <line x1="72%" x2="72%" y1="0" y2="100%" stroke="currentColor" />
      <line x1="86%" x2="86%" y1="0" y2="100%" stroke="currentColor" />
    </svg>
  );
}
