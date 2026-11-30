/**
 * api-endpoints.test.ts — endpoint x case x status matrix for createProxyApp.
 *
 * Every case drives the real Hono app with `globalThis.fetch` stubbed: no
 * network, no ports. The matrix asserts status, body shape and headers, and on
 * the failover paths also how many upstream calls happened and with which key.
 *
 * Rules this file follows:
 * - Each fetch call gets a fresh Response; a Response body is single-use.
 * - Error cases embed a canary in the upstream body and assert it never
 *   reaches the client.
 * - Upstream calls are selected by URL, never by `mock.calls[0]`: usage and
 *   catalogue probes share the same fetch stub.
 * - Time-dependent state (cooldown, retryAfterMs, rate-limit window) is read
 *   immediately after the request that caused it; no sleep.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { MockInstance } from 'vitest';
import { createProxyApp } from '../src/proxy.js';
import { resetModelsFetcherState } from '../src/models-fetcher.js';
import { resetUsageRefreshState } from '../src/usage-client.js';
import { MAX_BODY_SIZE, RECENT_REQUESTS_CAPACITY } from '../src/constants.js';
import type { ProxyConfig } from '../src/config.js';
import { restoreEnv, snapshotEnv } from './env-isolation.js';

const ENV_SNAPSHOT = snapshotEnv();

const ALPHA_KEY = 'sk-alpha-key-0001';
const BETA_KEY = 'sk-beta-key-0002';
const OC_KEY = 'oc_sk-oc-key-0001';
const KEY_LABELS = new Map([
  [ALPHA_KEY, 'alpha'],
  [BETA_KEY, 'beta'],
  [OC_KEY, 'oc'],
]);

/** Unique string embedded in upstream error bodies; no response may echo it. */
const CANARY = 'SAROS_TEST_CANARY_7c1f19';
const ALLOWED_ORIGIN = 'https://app.example.com';
const DENIED_ORIGIN = 'https://evil.example.net';

interface AppLike {
  request(input: string | Request, init?: RequestInit): Promise<Response>;
}

interface HealthKey {
  label: string;
  provider: string;
  enabled: boolean;
  entitled: boolean;
  disabledByConfig: boolean;
  retryAfterMs: number | null;
  lastError: { status: number | null; reason: string; at: string } | null;
}

interface HealthBody {
  status: string;
  keyCount: number;
  enabledCount: number;
  disabledCount: number;
  entitledCount: number;
  keys: HealthKey[];
  providers: Record<string, { total: number; enabled: number }>;
}

interface DiagnosisKey {
  label: string;
  provider: string;
  state: string;
  reason: string | null;
  lastStatus: number | null;
  retryAfterMs: number | null;
  detail: string | null;
}

interface DiagnosisBody {
  error: string;
  message: string;
  requestId: string;
  retryAfterMs: number | null;
  keys: DiagnosisKey[];
  causes: string[];
}

interface ModelsBody {
  object: string;
  data: Array<{ id: string; object: string }>;
}

interface DebugEntry {
  requestId: string;
  at: string;
  method: string;
  path: string;
  model: string | null;
  provider: string | null;
  keyLabel: string | null;
  status: number;
  durationMs: number;
  stream: boolean;
  attempt: number;
}

interface DebugBody {
  capacity: number;
  count: number;
  entries: DebugEntry[];
}

function makeConfig(overrides: Partial<ProxyConfig> = {}): ProxyConfig {
  return {
    port: 0,
    host: '127.0.0.1',
    upstreamBaseUrl: 'https://example.com',
    requestTimeoutMs: 30_000,
    circuitBreakerThreshold: 3,
    circuitBreakerCooldownMs: 60_000,
    allowedOrigins: ['*'],
    keys: [
      { label: 'alpha', key: ALPHA_KEY },
      { label: 'beta', key: BETA_KEY },
    ],
    ...overrides,
  };
}

type FetchHandler = (url: string, init: RequestInit | undefined) => Response | Promise<Response>;

function urlOf(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

/** Stub fetch; the handler runs once per call and must build a new Response. */
function stubFetch(handler: FetchHandler): MockInstance<typeof fetch> {
  return vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) =>
    Promise.resolve(handler(urlOf(input), init)));
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function sseResponse(...chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

function postChat(app: AppLike, body: string, path = '/v1/chat/completions'): Promise<Response> {
  return app.request(path, {
    method: 'POST',
    body,
    headers: { 'content-type': 'application/json' },
  });
}

async function readJson<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

function upstreamCallsTo(
  mock: MockInstance<typeof fetch>,
  suffix: string,
): Array<[string, RequestInit | undefined]> {
  return mock.mock.calls
    .filter(([input]) => urlOf(input).endsWith(suffix))
    .map(([input, init]) => [urlOf(input), init]);
}

/** Public labels of the keys that actually hit the chat upstream, in order. */
function calledLabels(mock: MockInstance<typeof fetch>): string[] {
  return upstreamCallsTo(mock, '/chat/completions').map(([, init]) => {
    const authorization = new Headers(init?.headers).get('authorization') ?? '';
    const key = authorization.replace(/^Bearer\s+/, '');
    return KEY_LABELS.get(key) ?? 'unknown';
  });
}

function expectNoCanary(body: unknown): void {
  expect(JSON.stringify(body)).not.toContain(CANARY);
}

beforeEach(() => {
  vi.restoreAllMocks();
  resetModelsFetcherState();
  resetUsageRefreshState();
  delete process.env.SAROS_DEBUG_BUFFER;
});

afterEach(() => {
  vi.restoreAllMocks();
  restoreEnv(ENV_SNAPSHOT);
});

// ---------------------------------------------------------------------------
// GET /health
// ---------------------------------------------------------------------------

describe('GET /health', () => {
  it('reports every key and the per-provider counts without credentials', async () => {
    const app = createProxyApp(makeConfig({
      keys: [
        { label: 'oc', key: OC_KEY, provider: 'opencode-go' },
        { label: 'cc', key: 'user_cc-key-0001', provider: 'commandcode' },
      ],
    }));

    const res = await app.request('/health');
    expect(res.status).toBe(200);
    const body = await readJson<HealthBody>(res);

    expect(body).toMatchObject({
      status: 'ok',
      keyCount: 2,
      enabledCount: 2,
      disabledCount: 0,
      entitledCount: 2,
    });
    expect(body.keys.map((key) => key.label)).toEqual(['oc', 'cc']);
    expect(body.keys.every((key) => key.enabled)).toBe(true);
    expect(body.providers).toEqual({
      'opencode-go': { total: 1, enabled: 1 },
      commandcode: { total: 1, enabled: 1 },
    });
    expect(JSON.stringify(body)).not.toContain(OC_KEY);
    expect(JSON.stringify(body)).not.toContain('user_cc-key-0001');
  });

  it('shows a key in cooldown after an upstream 429', async () => {
    stubFetch(() => jsonResponse({ error: 'rate limited' }, 429));
    const app = createProxyApp(makeConfig({
      circuitBreakerThreshold: 1,
      keys: [{ label: 'alpha', key: ALPHA_KEY }],
    }));

    const failed = await postChat(app, JSON.stringify({ model: 'm', messages: [] }));
    expect(failed.status).toBe(503);
    await failed.text();

    const body = await readJson<HealthBody>(await app.request('/health'));
    expect(body.enabledCount).toBe(0);
    expect(body.disabledCount).toBe(1);
    expect(body.keys[0]).toMatchObject({
      label: 'alpha',
      enabled: false,
      disabledByConfig: false,
      lastError: { status: 429, reason: 'rate_limit' },
    });
    expect(body.keys[0].retryAfterMs).toBeGreaterThan(0);
  });

  it('marks a key retired in config as disabledByConfig', async () => {
    const app = createProxyApp(makeConfig({
      keys: [
        { label: 'retired', key: ALPHA_KEY, enabled: false },
        { label: 'live', key: BETA_KEY },
      ],
    }));

    const body = await readJson<HealthBody>(await app.request('/health'));
    const retired = body.keys.find((key) => key.label === 'retired');
    const live = body.keys.find((key) => key.label === 'live');

    expect(retired).toMatchObject({ enabled: false, disabledByConfig: true, retryAfterMs: null });
    expect(live).toMatchObject({ enabled: true, disabledByConfig: false });
    expect(body).toMatchObject({ keyCount: 2, enabledCount: 1, disabledCount: 1 });
  });

  it('answers 200 with an empty pool when no key is configured', async () => {
    const app = createProxyApp(makeConfig({ keys: [] }));

    const res = await app.request('/health');
    expect(res.status).toBe(200);
    const body = await readJson<HealthBody>(res);
    expect(body).toMatchObject({
      status: 'ok',
      keyCount: 0,
      enabledCount: 0,
      disabledCount: 0,
      entitledCount: 0,
    });
    expect(body.keys).toEqual([]);
    expect(body.providers).toEqual({});
  });
});

// ---------------------------------------------------------------------------
// GET /debug/recent
// ---------------------------------------------------------------------------

describe('GET /debug/recent', () => {
  it('returns the access-entry shape for a proxied request', async () => {
    stubFetch((url) => (url.endsWith('/usage')
      ? jsonResponse({})
      : jsonResponse({ id: 'chatcmpl-1', choices: [] })));
    const app = createProxyApp(makeConfig());

    const proxied = await postChat(
      app,
      JSON.stringify({ model: 'm', messages: [] }),
      '/zen/go/v1/chat/completions',
    );
    expect(proxied.status).toBe(200);
    await proxied.text();

    const res = await app.request('/debug/recent');
    expect(res.status).toBe(200);
    const body = await readJson<DebugBody>(res);

    expect(body.capacity).toBe(RECENT_REQUESTS_CAPACITY);
    expect(body.count).toBe(1);
    const entry = body.entries[0];
    expect(entry).toMatchObject({
      method: 'POST',
      path: '/zen/go/v1/chat/completions',
      model: 'm',
      provider: 'opencode-go',
      status: 200,
      stream: false,
      attempt: 1,
    });
    expect(entry.requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(Number.isNaN(Date.parse(entry.at))).toBe(false);
    expect(typeof entry.durationMs).toBe('number');
    expect(['alpha', 'beta']).toContain(entry.keyLabel);
    expect(JSON.stringify(body)).not.toContain(ALPHA_KEY);
    expect(JSON.stringify(body)).not.toContain(BETA_KEY);
  });

  it('answers 404 when SAROS_DEBUG_BUFFER=0', async () => {
    process.env.SAROS_DEBUG_BUFFER = '0';
    const app = createProxyApp(makeConfig());

    const res = await app.request('/debug/recent');
    expect(res.status).toBe(404);
    expect(await readJson(res)).toEqual({ error: 'Not Found' });
  });
});

// ---------------------------------------------------------------------------
// GET /v1/models and GET /zen/go/v1/models
// ---------------------------------------------------------------------------

describe('GET /v1/models and GET /zen/go/v1/models', () => {
  it('serves the bundled catalog with the same ids on both routes', async () => {
    stubFetch(() => {
      throw new TypeError('offline');
    });
    const app = createProxyApp(makeConfig());

    const first = await app.request('/v1/models');
    const second = await app.request('/zen/go/v1/models');
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);

    const firstBody = await readJson<ModelsBody>(first);
    const secondBody = await readJson<ModelsBody>(second);
    expect(firstBody.object).toBe('list');
    expect(firstBody.data.length).toBeGreaterThan(0);
    expect(firstBody.data.every((model) => model.object === 'model')).toBe(true);
    expect(firstBody.data.every((model) => typeof model.id === 'string')).toBe(true);
    expect(secondBody.data.map((model) => model.id)).toEqual(firstBody.data.map((model) => model.id));
  });

  it('returns 429 with the documented body once the rate limit is reached', async () => {
    const fetchMock = stubFetch(() =>
      jsonResponse({ object: 'list', data: [{ id: 'm', object: 'model' }] }),
    );
    const app = createProxyApp(makeConfig());

    for (let i = 0; i < 100; i += 1) {
      const allowed = await app.request('/v1/models');
      expect(allowed.status).toBe(200);
      await allowed.text();
    }

    const limited = await app.request('/v1/models');
    expect(limited.status).toBe(429);
    expect(await readJson(limited)).toEqual({
      error: 'Too many requests, please try again later',
    });
    expect(limited.headers.get('retry-after')).not.toBeNull();
    // Warm buffer: 100 served responses cost one catalogue fetch.
    expect(upstreamCallsTo(fetchMock, '/zen/go/v1/models')).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// ALL /zen/go/v1/* and ALL /v1/*
// ---------------------------------------------------------------------------

describe('ALL /zen/go/v1/* and ALL /v1/*', () => {
  it.each([
    ['/v1/chat/completions', 'https://example.com/zen/go/v1/chat/completions'],
    ['/zen/go/v1/chat/completions', 'https://example.com/zen/go/v1/chat/completions'],
  ])('200 non-streaming via %s passes the body and attribution headers', async (path, upstreamUrl) => {
    const fetchMock = stubFetch((url) => (url.endsWith('/usage')
      ? jsonResponse({})
      : jsonResponse({ id: 'chatcmpl-1', choices: [] })));
    const app = createProxyApp(makeConfig());
    const payload = JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }] });

    const res = await postChat(app, payload, path);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: 'chatcmpl-1', choices: [] });
    expect(res.headers.get('x-proxy-request-id')).toBeTruthy();
    expect(res.headers.get('x-proxy-provider')).toBe('opencode-go');
    expect(['alpha', 'beta']).toContain(res.headers.get('x-proxy-key-label'));

    const calls = upstreamCallsTo(fetchMock, '/chat/completions');
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toBe(upstreamUrl);
    expect(String(calls[0][1]?.body)).toBe(payload);
  });

  it('200 streaming relays SSE and ends with [DONE] without buffering', async () => {
    const fetchMock = stubFetch((url) => {
      if (url.endsWith('/usage')) return jsonResponse({});
      return sseResponse(
        'data: {"id":"1","choices":[{"delta":{"content":"hi"}}]}\n\n',
        'data: [DONE]\n\n',
      );
    });
    const app = createProxyApp(makeConfig());

    const res = await postChat(
      app,
      JSON.stringify({ model: 'm', messages: [], stream: true }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/event-stream');
    expect(res.headers.get('cache-control')).toBe('no-cache');
    expect(res.headers.get('content-length')).toBeNull();
    expect(res.headers.get('x-proxy-provider')).toBe('opencode-go');

    const body = await res.text();
    expect(body).toContain('"delta":{"content":"hi"}');
    expect(body.endsWith('data: [DONE]\n\n')).toBe(true);
    expect(upstreamCallsTo(fetchMock, '/chat/completions')).toHaveLength(1);
  });

  it.each([204, 205, 304])(
    '%i upstream is passed through with an empty body and no invented content-type',
    async (status) => {
      const fetchMock = stubFetch((url) => {
        if (url.endsWith('/usage')) return jsonResponse({});
        return new Response(null, { status });
      });
      const app = createProxyApp(makeConfig());

      const res = await postChat(app, JSON.stringify({ model: 'm', messages: [] }));
      expect(res.status).toBe(status);
      expect(await res.text()).toBe('');
      expect(res.headers.get('content-type')).toBeNull();
      expect(res.headers.get('x-proxy-request-id')).toBeTruthy();
      expect(upstreamCallsTo(fetchMock, '/chat/completions')).toHaveLength(1);

      const health = await readJson<HealthBody>(await app.request('/health'));
      expect(health.enabledCount).toBe(2);
      expect(health.keys.every((key) => key.lastError === null)).toBe(true);
    },
  );

  it.each([204, 205, 304])(
    'a streaming request with a %i upstream response passes the status through',
    async (status) => {
      const fetchMock = stubFetch((url) => {
        if (url.endsWith('/usage')) return jsonResponse({});
        return new Response(null, { status });
      });
      const app = createProxyApp(makeConfig());

      const res = await postChat(
        app,
        JSON.stringify({ model: 'm', messages: [], stream: true }),
      );
      expect(res.status).toBe(status);
      expect(await res.text()).toBe('');
      expect(res.headers.get('content-type')).toBeNull();
      expect(res.headers.get('x-proxy-provider')).toBe('opencode-go');
      expect(upstreamCallsTo(fetchMock, '/chat/completions')).toHaveLength(1);

      const health = await readJson<HealthBody>(await app.request('/health'));
      expect(health.enabledCount).toBe(2);
      expect(health.keys.every((key) => key.lastError === null)).toBe(true);
    },
  );

  it.each([
    ['non-streaming', '{"model": "m", "messages": ['],
    ['streaming intent', '{"model": "m", "stream": true, "messages": ['],
  ])('400 malformed JSON (%s) is rejected locally without an upstream call', async (_name, body) => {
    const fetchMock = stubFetch(() => {
      throw new Error('fetch must not be called for malformed JSON');
    });
    const app = createProxyApp(makeConfig());

    const res = await postChat(app, body);
    expect(res.status).toBe(400);
    const parsed = await readJson<{ error: string; requestId: string }>(res);
    expect(parsed.error).toBe('Invalid JSON body');
    expect(parsed.requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('forwards a non-JSON content type untouched instead of rejecting it', async () => {
    const fetchMock = stubFetch((url) => (url.endsWith('/usage')
      ? jsonResponse({})
      : jsonResponse({ id: 'chatcmpl-1', choices: [] })));
    const app = createProxyApp(makeConfig());

    const res = await app.request('/v1/chat/completions', {
      method: 'POST',
      body: 'not json at all',
      headers: { 'content-type': 'text/plain' },
    });
    expect(res.status).toBe(200);
    await res.text();

    const calls = upstreamCallsTo(fetchMock, '/chat/completions');
    expect(calls).toHaveLength(1);
    expect(String(calls[0][1]?.body)).toBe('not json at all');
  });

  it.each([
    ['a missing model', '{}', 'model is required'],
    ['an unsupported model', JSON.stringify({ model: 'ghost-model' }), "Model 'ghost-model' is not supported"],
  ])('400 from the upstream for %s is passed through without leaking the payload', async (_name, requestBody, upstreamMessage) => {
    const fetchMock = stubFetch(() => jsonResponse({
      error: { message: upstreamMessage },
      canary: CANARY,
    }, 400));
    const app = createProxyApp(makeConfig());

    const res = await postChat(app, requestBody);
    expect(res.status).toBe(400);
    const body = await readJson<{ error: string; requestId: string }>(res);
    expect(body.error).toBe(upstreamMessage);
    expect(body.requestId).toMatch(/^[0-9a-f-]{36}$/);
    expectNoCanary(body);
    expect(upstreamCallsTo(fetchMock, '/chat/completions')).toHaveLength(1);

    const health = await readJson<HealthBody>(await app.request('/health'));
    expect(health.enabledCount).toBe(2);
  });

  it('413 rejects an oversized Content-Length before any upstream call', async () => {
    const fetchMock = stubFetch(() => {
      throw new Error('fetch must not be called for oversized requests');
    });
    const app = createProxyApp(makeConfig());

    const oversized = await app.request('/v1/chat/completions', {
      method: 'POST',
      body: '{}',
      headers: {
        'content-type': 'application/json',
        'content-length': String(MAX_BODY_SIZE + 1),
      },
    });
    expect(oversized.status).toBe(413);
    const body = await readJson<{ error: string; requestId: string }>(oversized);
    expect(body.error).toBe('Request body too large');
    expect(body.requestId).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('401 on every key becomes 503 with the auth diagnosis and one upstream call', async () => {
    const fetchMock = stubFetch(() => jsonResponse({ canary: CANARY }, 401));
    const app = createProxyApp(makeConfig({ keys: [{ label: 'alpha', key: ALPHA_KEY }] }));

    const res = await postChat(app, JSON.stringify({ model: 'm', messages: [] }));
    expect(res.status).toBe(503);
    const body = await readJson<DiagnosisBody>(res);

    expect(body.error).toBe('All API keys are temporarily unavailable');
    expect(body.keys).toHaveLength(1);
    expect(body.keys[0]).toMatchObject({
      label: 'alpha',
      state: 'disabled',
      reason: 'auth',
      lastStatus: 401,
    });
    expect(body.keys[0].retryAfterMs).toBeGreaterThan(0);
    expect(body.causes.join(' ')).toMatch(/revoked|rotated/i);
    expectNoCanary(body);
    expect(calledLabels(fetchMock)).toEqual(['alpha']);
  });

  it('403 entitlement from the usage probe removes the key and answers 503', async () => {
    const fetchMock = stubFetch((url) => {
      if (url.endsWith('/usage')) {
        return jsonResponse({
          error: {
            type: 'EntitlementError',
            message: 'OpenCode Go subscription required.',
          },
          canary: CANARY,
        }, 403);
      }
      return jsonResponse({ id: 'chatcmpl-1', choices: [] });
    });
    const app = createProxyApp(makeConfig({ keys: [{ label: 'alpha', key: ALPHA_KEY }] }));

    const first = await postChat(app, JSON.stringify({ model: 'm', messages: [] }));
    expect(first.status).toBe(200);
    await first.text();

    await vi.waitFor(async () => {
      const health = await readJson<HealthBody>(await app.request('/health'));
      expect(health.entitledCount).toBe(0);
    }, { timeout: 2_000 });

    const res = await postChat(app, JSON.stringify({ model: 'm', messages: [] }));
    expect(res.status).toBe(503);
    const body = await readJson<DiagnosisBody>(res);
    expect(body.keys[0]).toMatchObject({
      label: 'alpha',
      state: 'not_entitled',
      reason: null,
      lastStatus: null,
    });
    expect(body.causes.join(' ')).toMatch(/no plan/i);
    expectNoCanary(body);
    expect(calledLabels(fetchMock)).toEqual(['alpha']);
  });

  it('429 on every key becomes 503, opens a cooldown and calls one key', async () => {
    const fetchMock = stubFetch(() => jsonResponse({ error: 'rate limited', canary: CANARY }, 429));
    const app = createProxyApp(makeConfig({
      circuitBreakerThreshold: 1,
      keys: [{ label: 'alpha', key: ALPHA_KEY }],
    }));

    const res = await postChat(app, JSON.stringify({ model: 'm', messages: [] }));
    expect(res.status).toBe(503);
    const body = await readJson<DiagnosisBody>(res);
    expect(body.keys[0]).toMatchObject({
      label: 'alpha',
      state: 'disabled',
      reason: 'rate_limit',
      lastStatus: 429,
    });
    expect(body.keys[0].retryAfterMs).toBeGreaterThan(0);
    expect(body.causes.join(' ')).toMatch(/rate-limited|429/i);
    expectNoCanary(body);
    expect(calledLabels(fetchMock)).toEqual(['alpha']);

    const health = await readJson<HealthBody>(await app.request('/health'));
    expect(health.keys[0]).toMatchObject({
      enabled: false,
      lastError: { status: 429, reason: 'rate_limit' },
    });
    expect(health.keys[0].retryAfterMs).toBeGreaterThan(0);
  });

  it('500 fails over to the second key and answers 502 when every attempt fails', async () => {
    const fetchMock = stubFetch(() => jsonResponse({
      error: { message: 'internal upstream failure' },
      canary: CANARY,
    }, 500));
    const app = createProxyApp(makeConfig({ circuitBreakerThreshold: 1 }));

    const res = await postChat(app, JSON.stringify({ model: 'm', messages: [] }));
    expect(res.status).toBe(502);
    const body = await readJson<DiagnosisBody>(res);
    expect(body.error).toBe('Bad Gateway');
    expect(body.message).toBe('Upstream service unavailable after multiple attempts');
    expect(body.causes.join(' ')).toContain('alpha');
    expect(body.causes.join(' ')).toContain('beta');
    // Threshold 1 disables both keys, so the 502 carries their detail field —
    // the canary assertion now has something to bite.
    expect(body.keys.map((key) => key.label)).toEqual(['alpha', 'beta']);
    expect(body.keys.every((key) => key.detail === 'internal upstream failure')).toBe(true);
    expectNoCanary(body);
    expect(calledLabels(fetchMock)).toEqual(['alpha', 'beta']);
  });

  it('a network failure fails over and answers 502 with no stack in the body', async () => {
    const fetchMock = stubFetch(() => {
      throw new TypeError(`socket hang up ${CANARY} at upstream.internal`);
    });
    const app = createProxyApp(makeConfig());

    const res = await postChat(app, JSON.stringify({ model: 'm', messages: [] }));
    expect(res.status).toBe(502);
    const body = await readJson<DiagnosisBody>(res);
    expect(body.error).toBe('Bad Gateway');
    expect(JSON.stringify(body)).not.toContain('socket hang up');
    expect(JSON.stringify(body)).not.toContain('upstream.internal');
    expectNoCanary(body);
    expect(calledLabels(fetchMock)).toEqual(['alpha', 'beta']);
  });

  it('503 with an empty pool never calls the upstream', async () => {
    const fetchMock = stubFetch(() => {
      throw new Error('fetch must not be called with no keys');
    });
    const app = createProxyApp(makeConfig({ keys: [] }));

    const res = await postChat(app, JSON.stringify({ model: 'm', messages: [] }));
    expect(res.status).toBe(503);
    const body = await readJson<DiagnosisBody>(res);
    expect(body.error).toBe('All API keys are temporarily unavailable');
    expect(body.message).toBe('No usable API key.');
    expect(body.keys).toEqual([]);
    expect(body.causes).toEqual([]);
    expect(body.retryAfterMs).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('404 from the upstream is passed through, not turned into 502', async () => {
    const fetchMock = stubFetch(() => jsonResponse({
      error: { message: 'no such route' },
      canary: CANARY,
    }, 404));
    const app = createProxyApp(makeConfig());

    const res = await postChat(app, JSON.stringify({ model: 'm', messages: [] }));
    expect(res.status).toBe(404);
    const body = await readJson<{ error: string; requestId: string }>(res);
    expect(body.error).toBe('no such route');
    expectNoCanary(body);
    expect(calledLabels(fetchMock)).toEqual(['alpha']);

    const health = await readJson<HealthBody>(await app.request('/health'));
    expect(health.enabledCount).toBe(2);
  });

  it('a @provider pin with no key of that provider answers 503 naming the pin', async () => {
    const fetchMock = stubFetch(() => jsonResponse({}));
    const app = createProxyApp(makeConfig({ keys: [{ label: 'alpha', key: ALPHA_KEY }] }));

    const res = await postChat(
      app,
      JSON.stringify({ model: 'claude-opus-5@commandcode', messages: [] }),
    );
    expect(res.status).toBe(503);
    const body = await readJson<DiagnosisBody>(res);
    expect(body.message).toContain('commandcode');
    expect(body.causes.join(' ')).toContain('@commandcode');
    expect(calledLabels(fetchMock)).toEqual([]);
  });

  it('a @provider pin loses the suffix in the upstream body', async () => {
    const fetchMock = stubFetch((url) => (url.endsWith('/usage')
      ? jsonResponse({})
      : jsonResponse({ id: 'chatcmpl-1', choices: [] })));
    const app = createProxyApp(makeConfig({ keys: [{ label: 'oc', key: OC_KEY }] }));

    const res = await postChat(
      app,
      JSON.stringify({ model: 'm@opencode-go', messages: [] }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('x-proxy-provider')).toBe('opencode-go');
    const calls = upstreamCallsTo(fetchMock, '/chat/completions');
    expect(calls).toHaveLength(1);
    const sent = JSON.parse(String(calls[0][1]?.body)) as { model: string };
    expect(sent.model).toBe('m');
  });
});

// ---------------------------------------------------------------------------
// CORS preflight
// ---------------------------------------------------------------------------

describe('CORS preflight', () => {
  it('answers 204 and echoes the allowed origin', async () => {
    const fetchMock = stubFetch(() => jsonResponse({}));
    const app = createProxyApp(makeConfig({ allowedOrigins: ['https://*.example.com'] }));

    const res = await app.request('/v1/chat/completions', {
      method: 'OPTIONS',
      headers: {
        origin: ALLOWED_ORIGIN,
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'authorization, content-type',
      },
    });

    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBe(ALLOWED_ORIGIN);
    expect(res.headers.get('access-control-allow-methods')).toContain('POST');
    expect(res.headers.get('access-control-allow-headers')).toBe('authorization,content-type');
    expect(res.headers.get('access-control-expose-headers')).toBe(
      'X-Proxy-Key-Label,X-Proxy-Request-Id,X-Proxy-Provider',
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not grant a disallowed origin but still exposes the proxy headers', async () => {
    const fetchMock = stubFetch(() => jsonResponse({}));
    const app = createProxyApp(makeConfig({ allowedOrigins: ['https://*.example.com'] }));

    const res = await app.request('/v1/chat/completions', {
      method: 'OPTIONS',
      headers: {
        origin: DENIED_ORIGIN,
        'access-control-request-method': 'POST',
      },
    });

    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
    expect(res.headers.get('access-control-expose-headers')).toBe(
      'X-Proxy-Key-Label,X-Proxy-Request-Id,X-Proxy-Provider',
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
