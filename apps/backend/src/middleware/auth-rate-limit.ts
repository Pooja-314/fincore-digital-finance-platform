import { type RequestHandler } from 'express';

export interface LoginRateLimitOptions {
  windowMs?: number;
  maxAttempts?: number;
  maxEntries?: number;
  now?: () => number;
}

interface WindowEntry {
  count: number;
  resetAt: number;
}

/** Process-local emergency guard. Production multi-instance deployments need a shared store. */
export function createLoginRateLimit(options: LoginRateLimitOptions = {}): RequestHandler {
  const windowMs = options.windowMs ?? 15 * 60_000;
  const maxAttempts = options.maxAttempts ?? 5;
  const maxEntries = options.maxEntries ?? 10_000;
  const now = options.now ?? Date.now;
  if (
    ![windowMs, maxAttempts, maxEntries].every(Number.isSafeInteger) ||
    windowMs <= 0 ||
    maxAttempts <= 0 ||
    maxEntries <= 0
  ) {
    throw new Error('Login rate-limit settings must be positive safe integers');
  }

  const windows = new Map<string, WindowEntry>();
  return (req, res, next) => {
    const ip = req.ip?.trim();
    // Missing client identity cannot safely be treated as unlimited traffic.
    if (!ip) {
      res.status(503).json({
        error: { code: 'RATE_LIMIT_UNAVAILABLE', message: 'Login protection is unavailable' },
      });
      return;
    }

    const time = now();
    for (const [key, entry] of windows) {
      if (entry.resetAt <= time) windows.delete(key);
    }
    let entry = windows.get(ip);
    if (!entry) {
      // Fail closed when the bounded in-memory store is saturated.
      if (windows.size >= maxEntries) {
        res.status(503).json({
          error: {
            code: 'RATE_LIMIT_UNAVAILABLE',
            message: 'Login protection is temporarily unavailable',
          },
        });
        return;
      }
      entry = { count: 0, resetAt: time + windowMs };
      windows.set(ip, entry);
    }

    if (entry.count >= maxAttempts) {
      const retryAfter = Math.max(1, Math.ceil((entry.resetAt - time) / 1000));
      res.setHeader('Retry-After', String(retryAfter));
      res
        .status(429)
        .json({ error: { code: 'LOGIN_RATE_LIMITED', message: 'Too many login attempts' } });
      return;
    }

    entry.count += 1;
    next();
  };
}
