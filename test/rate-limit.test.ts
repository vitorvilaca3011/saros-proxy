import { describe, it, expect, afterEach, vi } from 'vitest';
import { Hono } from 'hono';
import {
  createRateLimitStore,
  createRateLimiter,
  type RateLimitOptions,
} from '../src/rate-limit.js';

const WINDOW_MS = 60_000;

function createTestApp(overrides: Partial<RateLimitOptions> = {}) {
  const app = new Hono();
  app.use('*', createRateLimiter({ windowMs: WINDOW_MS, limit: 2, ...overrides }));
  app.get('/ping', (c) => c.text('ok'));
  return app;
}

describe('createRateLimiter', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('allows exactly limit requests and rejects limit + 1 with the documented 429', async () => {
    const app = createTestApp({ limit: 2 });
    const init = { headers: { 'x-forwarded-for': '203.0.113.1' } };

    const first = await app.request('/ping', init);
    expect(first.status).toBe(200);
    expect(first.headers.get('ratelimit-policy')).toBe('2;w=60');
    expect(first.headers.get('ratelimit-limit')).toBe('2');
    expect(first.headers.get('ratelimit-remaining')).toBe('1');
    expect(first.headers.get('ratelimit-reset')).toBe('60');
    expect(first.headers.get('retry-after')).toBeNull();
    await first.text();

    const second = await app.request('/ping', init);
    expect(second.status).toBe(200);
    expect(second.headers.get('ratelimit-remaining')).toBe('0');
    await second.text();

    const limited = await app.request('/ping', init);
    expect(limited.status).toBe(429);
    expect(limited.headers.get('ratelimit-policy')).toBe('2;w=60');
    expect(limited.headers.get('ratelimit-limit')).toBe('2');
    expect(limited.headers.get('ratelimit-remaining')).toBe('0');
    expect(limited.headers.get('ratelimit-reset')).toBe('60');
    expect(limited.headers.get('retry-after')).toBe('60');
    expect(await limited.json()).toEqual({
      error: 'Too many requests, please try again later',
    });
  });

  it('resets the fixed window after windowMs and rounds header seconds up', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    const app = createTestApp({ limit: 1 });
    const init = { headers: { 'x-real-ip': '203.0.113.20' } };

    const first = await app.request('/ping', init);
    expect(first.status).toBe(200);
    await first.text();

    vi.advanceTimersByTime(1_500);
    const midway = await app.request('/ping', init);
    expect(midway.status).toBe(429);
    expect(midway.headers.get('retry-after')).toBe('59');
    expect(midway.headers.get('ratelimit-reset')).toBe('59');
    await midway.text();

    vi.advanceTimersByTime(58_500);
    const afterWindow = await app.request('/ping', init);
    expect(afterWindow.status).toBe(200);
    expect(afterWindow.headers.get('ratelimit-remaining')).toBe('0');
    expect(afterWindow.headers.get('ratelimit-reset')).toBe('60');
    await afterWindow.text();
  });

  it('keys default requests by x-forwarded-for, x-real-ip, test-injected remote and unknown', async () => {
    const app = new Hono();
    // `remote` is an optional context variable not populated by
    // @hono/node-server; this middleware injects it to exercise the fallback.
    app.use('*', async (c, next) => {
      const remote = c.req.header('x-test-remote');
      if (remote) c.set('remote', { address: remote });
      await next();
    });
    app.use('*', createRateLimiter({ windowMs: WINDOW_MS, limit: 1 }));
    app.get('/ping', (c) => c.text('ok'));

    let res = await app.request('/ping', {
      headers: { 'x-forwarded-for': '203.0.113.9, 10.0.0.1' },
    });
    expect(res.status).toBe(200);
    res = await app.request('/ping', {
      headers: { 'x-forwarded-for': '203.0.113.9 ,10.0.0.1' },
    });
    expect(res.status).toBe(429);
    res = await app.request('/ping', {
      headers: { 'x-forwarded-for': '203.0.113.10, 10.0.0.1' },
    });
    expect(res.status).toBe(200);

    res = await app.request('/ping', { headers: { 'x-real-ip': '198.51.100.1' } });
    expect(res.status).toBe(200);
    res = await app.request('/ping', { headers: { 'x-real-ip': '198.51.100.1' } });
    expect(res.status).toBe(429);

    res = await app.request('/ping', { headers: { 'x-test-remote': '192.0.2.7' } });
    expect(res.status).toBe(200);
    res = await app.request('/ping', { headers: { 'x-test-remote': '192.0.2.7' } });
    expect(res.status).toBe(429);

    res = await app.request('/ping');
    expect(res.status).toBe(200);
    res = await app.request('/ping');
    expect(res.status).toBe(429);
  });

  it('uses a custom keyGenerator to isolate clients', async () => {
    const app = createTestApp({
      limit: 1,
      keyGenerator: (c) => c.req.header('x-client-id') ?? 'anonymous',
    });

    const first = await app.request('/ping', { headers: { 'x-client-id': 'a' } });
    expect(first.status).toBe(200);
    const blocked = await app.request('/ping', { headers: { 'x-client-id': 'a' } });
    expect(blocked.status).toBe(429);
    const other = await app.request('/ping', { headers: { 'x-client-id': 'b' } });
    expect(other.status).toBe(200);
    const anonymous = await app.request('/ping');
    expect(anonymous.status).toBe(200);
    const anonymousBlocked = await app.request('/ping');
    expect(anonymousBlocked.status).toBe(429);
  });

  it('keeps counters isolated per app instance', async () => {
    const firstApp = createTestApp({ limit: 1 });
    const secondApp = createTestApp({ limit: 1 });
    const init = { headers: { 'x-real-ip': '203.0.113.30' } };

    const first = await firstApp.request('/ping', init);
    expect(first.status).toBe(200);
    const blocked = await firstApp.request('/ping', init);
    expect(blocked.status).toBe(429);
    const fresh = await secondApp.request('/ping', init);
    expect(fresh.status).toBe(200);
  });

  it('prunes expired keys opportunistically while keeping active ones', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    const store = createRateLimitStore(60_000);
    const app = createTestApp({ limit: 2, windowMs: 60_000, store });
    const forIp = (ip: string) => ({ headers: { 'x-real-ip': ip } });

    expect((await app.request('/ping', forIp('a'))).status).toBe(200);
    expect((await app.request('/ping', forIp('b'))).status).toBe(200);
    expect(store.size).toBe(2);

    vi.advanceTimersByTime(60_000);
    expect((await app.request('/ping', forIp('a'))).status).toBe(200);
    expect(store.size).toBe(1);

    vi.advanceTimersByTime(30_000);
    expect((await app.request('/ping', forIp('c'))).status).toBe(200);
    expect(store.size).toBe(2);

    vi.advanceTimersByTime(30_000);
    const cSecond = await app.request('/ping', forIp('c'));
    expect(cSecond.status).toBe(200);
    expect(cSecond.headers.get('ratelimit-remaining')).toBe('0');
    expect(cSecond.headers.get('ratelimit-reset')).toBe('30');
    expect(store.size).toBe(1);
  });
});
