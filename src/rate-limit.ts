/**
 * rate-limit.ts — Fixed-window in-memory rate limiter middleware.
 *
 * Each middleware instance owns its counters, so every app gets an isolated
 * store. No background timer is scheduled: expired clients are dropped
 * opportunistically when a request arrives after a full window, and a client's
 * window is renewed lazily on its next request.
 */

import type { Context, MiddlewareHandler } from 'hono';

// Optional context variable: callers/tests may populate it, but
// `@hono/node-server` does not set it (it exposes `getConnInfo(c)` instead).
// Direct connections without x-forwarded-for or x-real-ip fall back to 'unknown'.
declare module 'hono' {
  interface ContextVariableMap {
    remote?: { address: string };
  }
}

export interface RateLimitOptions {
  /** Fixed window duration in milliseconds. */
  windowMs: number;
  /** Requests allowed per window; the next one is rejected with 429. */
  limit: number;
  /** Client key. Defaults to forwarded IP, real IP, optional remote variable, then 'unknown'. */
  keyGenerator?: (c: Context) => string;
  /** Counter store; defaults to a fresh in-memory store owned by this middleware. */
  store?: RateLimitStore;
}

export interface RateLimitClient {
  hits: number;
  resetAt: number;
}

export interface RateLimitStore {
  /** Drops expired keys when at least one full window has passed since the previous prune. */
  prune(now: number): void;
  /** Counts one request for the key, starting a new window when it expired. */
  hit(key: string, now: number): RateLimitClient;
  /** Number of tracked keys, including expired entries not yet pruned. */
  readonly size: number;
}

const RATE_LIMIT_ERROR = { error: 'Too many requests, please try again later' } as const;

function defaultKeyGenerator(c: Context): string {
  const forwarded = c.req.header('x-forwarded-for');
  if (forwarded) return forwarded.split(',')[0].trim();
  const realIp = c.req.header('x-real-ip');
  if (realIp) return realIp;
  return c.get('remote')?.address ?? 'unknown';
}

export function createRateLimitStore(windowMs: number): RateLimitStore {
  const clients = new Map<string, RateLimitClient>();
  let lastPrune = 0;

  const prune = (now: number): void => {
    if (now - lastPrune < windowMs) return;
    lastPrune = now;
    for (const [key, client] of clients) {
      if (client.resetAt <= now) clients.delete(key);
    }
  };

  const hit = (key: string, now: number): RateLimitClient => {
    let client = clients.get(key);
    if (!client || client.resetAt <= now) {
      client = { hits: 0, resetAt: now + windowMs };
      clients.set(key, client);
    }
    client.hits += 1;
    return client;
  };

  return {
    prune,
    hit,
    get size() {
      return clients.size;
    },
  };
}

export function createRateLimiter(options: RateLimitOptions): MiddlewareHandler {
  const {
    windowMs,
    limit,
    keyGenerator = defaultKeyGenerator,
    store = createRateLimitStore(windowMs),
  } = options;

  return async (c, next) => {
    const now = Date.now();
    store.prune(now);

    const key = keyGenerator(c);
    const client = store.hit(key, now);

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
