/** Decimal places for a currency, for records that do not include them. */
export function currencyDigits(currencyCode: string): number {
  try {
    return (
      new Intl.NumberFormat('en-US', {
        style: 'currency',
        currency: currencyCode,
      }).resolvedOptions().maximumFractionDigits ?? 2
    );
  } catch {
    return 2;
  }
}

/** Formats integer minor units exactly. Amounts never pass through floating point. */
export function formatMoney(
  minor: string | bigint,
  currencyCode: string,
  digits = currencyDigits(currencyCode),
): string {
  const value = BigInt(minor);
  const sign = value < 0n ? '−' : '';
  const absolute = (value < 0n ? -value : value).toString().padStart(digits + 1, '0');
  const whole = BigInt(absolute.slice(0, absolute.length - digits)).toLocaleString('en-US');
  const fraction = digits > 0 ? `.${absolute.slice(-digits)}` : '';
  return `${sign}${currencySymbol(currencyCode)}${whole}${fraction}`;
}

function currencySymbol(currencyCode: string): string {
  try {
    const symbol = new Intl.NumberFormat('en-US', { style: 'currency', currency: currencyCode })
      .formatToParts(0)
      .find(({ type }) => type === 'currency')?.value;
    return symbol && symbol !== currencyCode ? symbol : `${currencyCode} `;
  } catch {
    return `${currencyCode} `;
  }
}

/** For chart geometry only; displayed amounts use formatMoney. */
export function toChartNumber(minor: bigint, digits: number): number {
  return Number(minor) / 10 ** digits;
}

export function formatDate(value: string | null): string {
  if (!value) return '—';
  return new Date(value).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
}

export function formatDateTime(value: string | null): string {
  if (!value) return '—';
  return new Date(value).toLocaleString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function formatCount(value: number): string {
  return value.toLocaleString('en-US');
}

/** PAYMENT_LINK_MISMATCH → Payment link mismatch */
export function humanize(value: string): string {
  const words = value.replaceAll('_', ' ').toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function plural(count: number, one: string, many = `${one}s`): string {
  return `${formatCount(count)} ${count === 1 ? one : many}`;
}
