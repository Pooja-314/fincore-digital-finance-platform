import clsx from 'clsx';
import { LoaderCircle } from 'lucide-react';
import Link from 'next/link';
import type { ButtonHTMLAttributes, ReactNode } from 'react';

type Variant = 'primary' | 'secondary' | 'ghost' | 'danger';

export function buttonClass(variant: Variant = 'primary', size: 'md' | 'sm' = 'md'): string {
  return clsx(
    'inline-flex shrink-0 items-center justify-center gap-2 rounded-xl font-medium whitespace-nowrap transition-colors disabled:cursor-not-allowed disabled:opacity-55',
    size === 'md' ? 'h-11 px-5' : 'h-9 px-3.5 text-sm',
    {
      primary: 'bg-brand text-white hover:bg-brand-dark',
      secondary: 'border border-line bg-white text-ink hover:border-faint/60 hover:bg-canvas',
      ghost: 'text-muted hover:bg-navy/5 hover:text-ink',
      danger: 'bg-danger text-white hover:bg-danger/90',
    }[variant],
  );
}

export function Button({
  variant,
  size,
  busy = false,
  className,
  children,
  disabled,
  type = 'button',
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: Variant;
  size?: 'md' | 'sm';
  busy?: boolean;
}) {
  return (
    <button
      type={type}
      className={clsx(buttonClass(variant, size), className)}
      disabled={disabled === true || busy}
      aria-busy={busy}
      {...props}
    >
      {busy ? <LoaderCircle className="size-4 animate-spin" aria-hidden="true" /> : null}
      {children}
    </button>
  );
}

export function ButtonLink({
  href,
  variant,
  size,
  className,
  children,
}: {
  href: string;
  variant?: Variant;
  size?: 'md' | 'sm';
  className?: string;
  children: ReactNode;
}) {
  return (
    <Link href={href} className={clsx(buttonClass(variant, size), className)}>
      {children}
    </Link>
  );
}
