import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/env.js';

const validConfig = {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://user:password@localhost:5432/fincore_test',
  JWT_ACCESS_SECRET: 'test_access_token_secret_with_sufficient_entropy_001',
  JWT_REFRESH_SECRET: 'test_refresh_token_secret_with_sufficient_entropy_002',
  PAYMENT_WEBHOOK_SECRET: 'test_webhook_signing_secret_with_sufficient_entropy_003',
};

describe('environment secret validation', () => {
  it('accepts high-entropy JWT secrets', () => {
    expect(() => loadConfig(validConfig)).not.toThrow();
  });

  it.each([
    ['JWT_ACCESS_SECRET', 'replace_with_min_32_char_random_jwt_access_secret'],
    ['JWT_REFRESH_SECRET', 'change_me_jwt_refresh_secret_with_32_chars'],
    ['JWT_ACCESS_SECRET', 'a'.repeat(64)],
  ])('rejects weak or placeholder %s values', (key, value) => {
    expect(() => loadConfig({ ...validConfig, [key]: value })).toThrow(/JWT/);
  });
});
