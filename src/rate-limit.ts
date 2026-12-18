/**
 * rate-limit.ts — Fixed-window in-memory rate limiter middleware.
 *
 * Each middleware instance owns its counters, so every app gets an isolated
 * store. No background timer is scheduled: expired clients are dropped
 * opportunistically when a request arrives after a full window, and a client's
 * window is renewed lazily on its next request.
 */

import type { Context, MiddlewareHandler } from 'hono';

// `@hono/node-server` puts the socket address on the context; declare it here
// because this module is where the fallback key generator reads it.
declare module 'hono' {
  interface ContextVariableMap {
    remote: { address: string };
  }
}

export interface RateLimitOptions {
  /** Fixed window duration in milliseconds. */
  windowMs: number;
  /** Requests allowed per window; the next one is rejected with 429. */
  limit: number;
  /** Client key. Defaults to forwarded IP, real IP, socket address, then 'unknown'. */
  keyGenerator?: (c: Context) => string;
}

interface ClientWindow {
  hits: number;
  resetAt: number;
}

const RATE_LIMIT_ERROR = { error: 'Too many requests, please try again later' } as const;

function defaultKeyGenerator(c: Context): string {
  const forwarded = c.req.header('x-forwarded-for');
  if (forwarded) return forwarded.split(',')[0].trim();
  const realIp = c.req.header('x-real-ip');
  if (realIp) return realIp;
  return c.get('remote')?.address ?? 'unknown';
}

export function createRateLimiter(options: RateLimitOptions): MiddlewareHandler {
  const { windowMs, limit, keyGenerator = defaultKeyGenerator } = options;
  const clients = new Map<string, ClientWindow>();
  let lastSweep = 0;

  const sweepExpired = (now: number): void => {
    if (now - lastSweep < windowMs) return;
    lastSweep = now;
    for (const [key, client] of clients) {
      if (client.resetAt <= now) clients.delete(key);
    }
  };

  return async (c, next) => {
    const now = Date.now();
    sweepExpired(now);

    const key = keyGenerator(c);
    let client = clients.get(key);
    if (!client || client.resetAt <= now) {
      client = { hits: 0, resetAt: now + windowMs };
      clients.set(key, client);
    }
    client.hits += 1;

    const windowSeconds = Math.ceil(windowMs / 1_000);
    const resetSeconds = Math.max(0, Math.ceil((client.resetAt - now) / 1_000));
    c.header('RateLimit-Policy', `${limit};w=${windowSeconds}`);
    c.header('RateLimit-Limit', String(limit));
    c.header('RateLimit-Remaining', String(Math.max(limit - client.hits, 0)));
    c.header('RateLimit-Reset', String(resetSeconds));

    if (client.hits > limit) {
      c.header('Retry-After', String(resetSeconds));
      return c.json(RATE_LIMIT_ERROR, 429);
    }

    await next();
  };
}
