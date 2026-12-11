import clsx from 'clsx';

export function LogoMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" className={className} aria-hidden="true">
      <rect width="32" height="32" rx="9" className="fill-brand" />
      <path d="M9 8h14v4.5H13.5V16H9z" fill="#fff" />
      <path d="M9 18.5h11V23h-6.5v2H9z" fill="#5eead4" />
    </svg>
  );
}

export function Logo({
  inverted = false,
  compact = false,
}: {
  inverted?: boolean;
  compact?: boolean;
}) {
  return (
    <span className="inline-flex items-center gap-2.5">
      <LogoMark className="size-8 shrink-0" />
      <span
        className={clsx(
          'text-[1.1875rem] font-semibold tracking-[-0.03em]',
          inverted ? 'text-white' : 'text-navy',
          compact && 'md:max-lg:sr-only',
        )}
      >
        FinCore
      </span>
    </span>
  );
}

export function Disclaimer({ className }: { className?: string }) {
  return (
    <p className={clsx('text-[0.8125rem] text-muted', className)}>
      FinCore is an educational financial simulation. No real money or banking services are
      involved.
    </p>
  );
}
