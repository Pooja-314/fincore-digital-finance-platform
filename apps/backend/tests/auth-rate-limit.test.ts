import { describe, expect, it, vi } from 'vitest';
import { type Request, type Response } from 'express';
import { createLoginRateLimit } from '../src/middleware/auth-rate-limit.js';

function invoke(middleware: ReturnType<typeof createLoginRateLimit>, ip = '203.0.113.7') {
  const req = { ip } as unknown as Request;
  const responseState: { statusCode: number; headers: Map<string, string>; body: unknown } = {
    statusCode: 200,
    headers: new Map<string, string>(),
    body: undefined,
  };
  const response = {
    setHeader(name: string, value: string) {
      responseState.headers.set(name, value);
      return response;
    },
    status(code: number) {
      responseState.statusCode = code;
      return response;
    },
    json(body: unknown) {
      responseState.body = body;
      return response;
    },
  } as unknown as Response;
  const next = vi.fn();
  middleware(req, response, next);
  return { response: responseState, next };
}

describe('createLoginRateLimit', () => {
  it('allows the configured attempts and rejects the next with Retry-After', () => {
    const middleware = createLoginRateLimit({
      maxAttempts: 2,
      windowMs: 60_000,
      now: () => 10_000,
    });
    expect(invoke(middleware).next).toHaveBeenCalledOnce();
    expect(invoke(middleware).next).toHaveBeenCalledOnce();
    const rejected = invoke(middleware);
    expect(rejected.next).not.toHaveBeenCalled();
    expect(rejected.response.statusCode).toBe(429);
    expect(rejected.response.headers.get('Retry-After')).toBe('60');
  });

  it('resets expired windows and keeps client addresses isolated', () => {
    let time = 100;
    const middleware = createLoginRateLimit({ maxAttempts: 1, windowMs: 10, now: () => time });
    invoke(middleware, '198.51.100.1');
    expect(invoke(middleware, '198.51.100.2').response.statusCode).toBe(200);
    expect(invoke(middleware, '198.51.100.1').response.statusCode).toBe(429);
    time = 111;
    expect(invoke(middleware, '198.51.100.1').response.statusCode).toBe(200);
  });

  it('fails closed for missing identity or a saturated bounded store', () => {
    const missing = invoke(createLoginRateLimit(), '');
    expect(missing.response.statusCode).toBe(503);
    const bounded = createLoginRateLimit({ maxEntries: 1 });
    invoke(bounded, '192.0.2.1');
    expect(invoke(bounded, '192.0.2.2').response.statusCode).toBe(503);
  });

  it('rejects invalid configuration at startup', () => {
    expect(() => createLoginRateLimit({ maxAttempts: 0 })).toThrow();
  });
});
