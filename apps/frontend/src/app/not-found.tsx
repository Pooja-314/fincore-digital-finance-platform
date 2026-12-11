import Link from 'next/link';
import { Logo } from '@/components/brand';

export default function NotFound() {
  return (
    <main className="grid min-h-dvh place-items-center p-6">
      <div className="max-w-sm text-center">
        <div className="mb-8 flex justify-center">
          <Logo />
        </div>
        <h1 className="text-2xl font-semibold">Page not found</h1>
        <p className="mt-2 text-muted">The page may have moved, or the link may be wrong.</p>
        <Link
          href="/"
          className="mt-6 inline-flex h-11 items-center rounded-xl bg-brand px-5 font-medium text-white hover:bg-brand-dark"
        >
          Go to FinCore
        </Link>
      </div>
    </main>
  );
}
