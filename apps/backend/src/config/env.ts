import { z } from 'zod';

const ttlPattern = /^\d+[smhd]$/;

const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
    BACKEND_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
    DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
    JWT_ACCESS_SECRET: z.string().min(32, 'JWT_ACCESS_SECRET must be at least 32 characters long'),
    JWT_REFRESH_SECRET: z
      .string()
      .min(32, 'JWT_REFRESH_SECRET must be at least 32 characters long'),
    JWT_ACCESS_TTL: z
      .string()
      .regex(ttlPattern, 'JWT_ACCESS_TTL must match e.g. 15m, 1h, 30s')
      .default('15m'),
    JWT_REFRESH_TTL: z
      .string()
      .regex(ttlPattern, 'JWT_REFRESH_TTL must match e.g. 7d, 24h')
      .default('7d'),
    CORS_ALLOWED_ORIGINS: z.string().default('http://localhost:3000'),
  })
  .refine((env) => env.JWT_ACCESS_SECRET !== env.JWT_REFRESH_SECRET, {
    message: 'JWT_ACCESS_SECRET and JWT_REFRESH_SECRET must be distinct values',
    path: ['JWT_REFRESH_SECRET'],
  });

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
