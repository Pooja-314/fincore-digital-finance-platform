import { z } from 'zod';

const ttlPattern = /^\d+[smhd]$/;

/**
 * Secrets that are publicly known, shipped in examples, or obviously placeholders.
 * These must never be accepted as a webhook signing secret, even in development.
 */
const INSECURE_WEBHOOK_SECRETS = new Set([
  'sandbox_mock_webhook_signing_secret_0001',
  'replace_with_sandbox_webhook_signing_secret',
  'replace_with_min_32_char_random_webhook_signing_secret',
]);

function isStrongWebhookSecret(value: string): boolean {
  if (INSECURE_WEBHOOK_SECRETS.has(value)) {
    return false;
  }
  if (/replace[_-]?with|change[_-]?me|example|placeholder/i.test(value)) {
    return false;
  }
  // Reject low-entropy strings such as a single repeated character or a short pattern.
  return new Set(value).size >= 10;
}

function isStrongJwtSecret(value: string): boolean {
  if (
    /replace[_-]?with|change[_-]?me|example|placeholder|your[_-]?jwt|default[_-]?secret/i.test(
      value,
    )
  ) {
    return false;
  }
  return new Set(value).size >= 10;
}

const webhookSecretSchema = z
  .string()
  .min(32, 'PAYMENT_WEBHOOK_SECRET must be at least 32 characters long')
  .refine(isStrongWebhookSecret, {
    error: 'PAYMENT_WEBHOOK_SECRET must be a non-placeholder secret with sufficient entropy',
  });

const jwtSecretSchema = z
  .string()
  .min(32, 'JWT secrets must be at least 32 characters long')
  .refine(isStrongJwtSecret, {
    error: 'JWT secrets must not be placeholders and must have sufficient entropy',
  });

const booleanString = z.enum(['true', 'false']).transform((value) => value === 'true');

/**
 * Express "trust proxy" as a validated hop count. "false" (the default) trusts no proxy, so
 * req.ip is the socket address and X-Forwarded-For is ignored. "1" to "3" trust exactly that
 * many reverse-proxy hops, counted from the right of X-Forwarded-For. Set it to the verified
 * number of proxies in front of the deployment: too low makes clients share one rate-limit
 * bucket, too high lets clients choose their own req.ip. "true", IP lists and subnet names are
 * rejected: trusting every hop would let a client choose its own req.ip by forging the header.
 */
const trustProxySchema = z
  .string()
  .trim()
  .default('false')
  .transform((value) => (value === '' ? 'false' : value))
  .refine((value) => value === 'false' || /^[1-3]$/.test(value), {
    error: 'TRUST_PROXY must be "false" or a proxy hop count from 1 to 3',
  })
  .transform((value): false | number => (value === 'false' ? false : Number(value)));

const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
    BACKEND_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
    DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
    JWT_ACCESS_SECRET: jwtSecretSchema,
    JWT_REFRESH_SECRET: jwtSecretSchema,
    JWT_ACCESS_TTL: z
      .string()
      .regex(ttlPattern, 'JWT_ACCESS_TTL must match e.g. 15m, 1h, 30s')
      .default('15m'),
    JWT_REFRESH_TTL: z
      .string()
      .regex(ttlPattern, 'JWT_REFRESH_TTL must match e.g. 7d, 24h')
      .default('7d'),
    CORS_ALLOWED_ORIGINS: z.string().default('http://localhost:3000'),
    TRUST_PROXY: trustProxySchema,
    // Required in every environment. Never fall back to a public/default value.
    PAYMENT_WEBHOOK_SECRET: webhookSecretSchema,
    PAYMENT_WEBHOOK_REPLAY_WINDOW_SECONDS: z.coerce.number().int().min(30).max(3600).default(300),
    // PostgreSQL-backed notification worker. Delivery is MOCK-only in this milestone.
    NOTIFICATION_WORKER_ENABLED: booleanString.default(true),
    NOTIFICATION_WORKER_POLL_INTERVAL_MS: z.coerce
      .number()
      .int()
      .min(100)
      .max(3_600_000)
      .default(5000),
    NOTIFICATION_WORKER_BATCH_SIZE: z.coerce.number().int().min(1).max(500).default(25),
    NOTIFICATION_WORKER_LEASE_MS: z.coerce.number().int().min(1000).max(3_600_000).default(60_000),
    NOTIFICATION_WORKER_BACKOFF_BASE_MS: z.coerce
      .number()
      .int()
      .min(100)
      .max(3_600_000)
      .default(1000),
    NOTIFICATION_WORKER_BACKOFF_MAX_MS: z.coerce
      .number()
      .int()
      .min(1000)
      .max(86_400_000)
      .default(300_000),
    NOTIFICATION_WORKER_DELIVERY_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .min(100)
      .max(300_000)
      .default(10_000),
    // Milestone 4 Stage C: bounded, read-only reconciliation engine.
    RECONCILIATION_BATCH_SIZE: z.coerce.number().int().min(1).max(5000).default(500),
    RECONCILIATION_MAX_DISCREPANCIES: z.coerce.number().int().min(1).max(100_000).default(10_000),
    RECONCILIATION_STATEMENT_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .min(1000)
      .max(300_000)
      .default(30_000),
    RECONCILIATION_STALE_WEBHOOK_SECONDS: z.coerce.number().int().min(60).max(86_400).default(900),
    RECONCILIATION_STALE_RUN_MS: z.coerce
      .number()
      .int()
      .min(60_000)
      .max(86_400_000)
      .default(1_800_000),
    // Optional FinCore AI Assistant (analytics service). Unset: the assistant route returns 503.
    ANALYTICS_SERVICE_URL: z
      .url()
      .optional()
      .or(z.literal('').transform(() => undefined)),
    INTERNAL_SERVICE_TOKEN: z.string().optional(),
    ASSISTANT_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120_000).default(45_000),
  })
  .refine((env) => env.JWT_ACCESS_SECRET !== env.JWT_REFRESH_SECRET, {
    error: 'JWT_ACCESS_SECRET and JWT_REFRESH_SECRET must be distinct values',
    path: ['JWT_REFRESH_SECRET'],
  })
  .refine(
    (env) => env.NOTIFICATION_WORKER_BACKOFF_MAX_MS >= env.NOTIFICATION_WORKER_BACKOFF_BASE_MS,
    {
      error:
        'NOTIFICATION_WORKER_BACKOFF_MAX_MS must be greater than or equal to NOTIFICATION_WORKER_BACKOFF_BASE_MS',
      path: ['NOTIFICATION_WORKER_BACKOFF_MAX_MS'],
    },
  );

export type BackendConfig = z.infer<typeof envSchema> & {
  corsOrigins: string[];
};

export function loadConfig(source: NodeJS.ProcessEnv = process.env): BackendConfig {
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid backend configuration: ${details}`);
  }

  const corsOrigins = parsed.data.CORS_ALLOWED_ORIGINS.split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);

  return {
    ...parsed.data,
    corsOrigins,
  };
}
