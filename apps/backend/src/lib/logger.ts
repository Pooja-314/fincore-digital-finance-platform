const REDACTED_KEYS = new Set([
  'password',
  'passwordhash',
  'password_hash',
  'authorization',
  'cookie',
  'token',
  'accesstoken',
  'refreshtoken',
  'tokenhash',
  'token_hash',
  'secret',
  'jwt_access_secret',
  'jwt_refresh_secret',
]);

function redactValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item));
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = REDACTED_KEYS.has(k.toLowerCase()) ? '[REDACTED]' : redactValue(v);
    }
    return out;
  }
  return value;
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export function logEvent(level: LogLevel, event: string, meta: Record<string, unknown> = {}): void {
  if (process.env.NODE_ENV === 'test' && level !== 'error') {
    return;
  }
  const entry = {
    timestamp: new Date().toISOString(),
    service: '@fincore/backend',
    level,
    event,
    ...(redactValue(meta) as Record<string, unknown>),
  };
  const serialized = JSON.stringify(entry);
  if (level === 'error') {
    console.error(serialized);
  } else {
    console.log(serialized);
  }
}
