/**
 * e2e.test.ts — Comprehensive E2E tests for Saros.
 *
 * Starts a real mock upstream server and real proxy servers, then makes
 * real HTTP requests to verify the full request/response lifecycle.
 *
 * Run: npx vitest run test/e2e.test.ts
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { createServer, type Server, type IncomingMessage, type IncomingHttpHeaders } from 'node:http';
import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';

import { createProxyApp } from '../src/proxy.js';
import { resetModelsFetcherState } from '../src/models-fetcher.js';
import { logger } from '../src/logger.js';
import { getVersion } from '../src/version.js';
import { getKeyTokenUsage, resetTokenUsage } from '../src/token-usage.js';
import { validateConfig } from '../src/config.js';
import type { ProxyConfig } from '../src/config.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', (chunk: string) => (body += chunk));
    req.on('end', () => resolve(body));
  });
}

async function collectStream(response: Response): Promise<string> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let result = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    result += decoder.decode(value, { stream: true });
  }
  return result;
}

// ---------------------------------------------------------------------------
// Mock Upstream Server
// ---------------------------------------------------------------------------

interface LogEntry {
  method: string;
  url: string;
  auth: string;
  body: string;
  headers: IncomingHttpHeaders;
}

interface UpstreamControl {
  setResponse(authHeader: string, status: number, body: string, headers?: Record<string, string>): void;
  setDefaultResponse(status: number, body: string, headers?: Record<string, string>): void;
  /** Make the first N chat-completion requests fail; usage probes are unaffected. */
  setFailNextChat(n: number, status: number, body?: string): void;
  setDelay(ms: number): void;
  setStreamError(v: boolean): void;
  setStreamChunks(chunks: string[]): void;
  getRequestLog(): LogEntry[];
  reset(): void;
}

function createMockUpstream(): { server: Server; control: UpstreamControl } {
  const customResponses = new Map<string, { status: number; headers: Record<string, string>; body: string }>();
  let defaultResponse: { status: number; headers: Record<string, string>; body: string } | null = null;
  let failRemaining = 0;
  let failStatus = 500;
  let failBody = '{"error":"simulated failure"}';
  let delayMs = 0;
  let streamError = false;
  let streamChunks: string[] = [];
  const requestLog: LogEntry[] = [];

  const server = createServer(async (req, res) => {
    const body = await readBody(req);
    const url = req.url || '';
    const method = req.method || '';
    const auth = req.headers['authorization'] || '';

    requestLog.push({ method, url, auth, body, headers: req.headers });

    // Custom response by auth header (highest priority)
    if (customResponses.has(auth)) {
      const resp = customResponses.get(auth)!;
      res.writeHead(resp.status, resp.headers);
      res.end(resp.body);
      return;
    }

    // Default static response (ignores route)
    if (defaultResponse) {
      res.writeHead(defaultResponse.status, defaultResponse.headers);
      res.end(defaultResponse.body);
      return;
    }

    // Fail-first-N chat mode: usage probes are background traffic, not the
    // request the case is exercising.
    if (failRemaining > 0 && method === 'POST' && url.includes('/chat/completions')) {
      failRemaining--;
      res.writeHead(failStatus, { 'Content-Type': 'application/json' });
      res.end(failBody);
      return;
    }

    // Artificial delay (for timeout testing)
    if (delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }

    // --- Route handlers ---

    if (url === '/zen/go/v1/models' && method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'X-Custom': 'models-header',
      });
      res.end(JSON.stringify({
        object: 'list',
        data: [
          { id: 'gpt-4', object: 'model', created: 1687882411, owned_by: 'openai' },
          { id: 'gpt-3.5-turbo', object: 'model', created: 1687882411, owned_by: 'openai' },
        ],
      }));
      return;
    }

    if (url === '/zen/go/v1/models' && method === 'HEAD') {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'X-Custom': 'models-header',
      });
      res.end();
      return;
    }

    if (url === '/zen/go/v1/chat/completions' && method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ object: 'chat.completion', choices: [] }));
      return;
    }

    if (url === '/zen/go/v1/chat/completions' && method === 'POST') {
      let request: Record<string, unknown> = {};
      try {
        request = JSON.parse(body);
      } catch { /* empty */ }

      if (request.stream === true) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
          'X-Custom': 'stream-header',
        });

        if (streamError) {
          res.write('data: {"choices":[{"delta":{"content":"Hello"}}]}\n\n');
          res.write('data: {"error":{"message":"API error"}}\n\n');
        } else if (streamChunks.length > 0) {
          for (const chunk of streamChunks) {
            res.write(chunk);
          }
        } else {
          res.write('data: {"choices":[{"delta":{"content":"Hello"}}]}\n\n');
          res.write('data: {"choices":[{"delta":{"content":" world"}}]}\n\n');
          res.write('data: [DONE]\n\n');
        }
        res.end();
      } else {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'X-Custom': 'chat-header',
        });
        res.end(JSON.stringify({
          id: 'chatcmpl-e2e-test',
          object: 'chat.completion',
          created: 1687882411,
          model: 'gpt-4',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'Hello world from mock' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 },
        }));
      }
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });

  const control: UpstreamControl = {
    setResponse(authHeader, status, body, headers = { 'Content-Type': 'application/json' }) {
      customResponses.set(authHeader, { status, headers, body });
    },
    setDefaultResponse(status, body, headers = { 'Content-Type': 'application/json' }) {
      defaultResponse = { status, headers, body };
    },
    setFailNextChat(n, status, body) {
      failRemaining = n;
      failStatus = status;
      if (body !== undefined) failBody = body;
    },
    setDelay(ms) { delayMs = ms; },
    setStreamError(v) { streamError = v; },
    setStreamChunks(chunks) { streamChunks = chunks; },
    getRequestLog() { return requestLog; },
    reset() {
      customResponses.clear();
      defaultResponse = null;
      failRemaining = 0;
      failStatus = 500;
      failBody = '{"error":"simulated failure"}';
      delayMs = 0;
      streamError = false;
      streamChunks = [];
      requestLog.length = 0;
    },
  };

  return { server, control };
}

// ---------------------------------------------------------------------------
// Test infrastructure
// ---------------------------------------------------------------------------

function baseConfig(upstreamPort: number): ProxyConfig {
  return {
    port: 0,
    host: '127.0.0.1',
    keys: [
      { label: 'key-1', key: 'sk-e2e-test-1111111111111111' },
      { label: 'key-2', key: 'sk-e2e-test-2222222222222222' },
    ],
    circuitBreakerThreshold: 3,
    circuitBreakerCooldownMs: 500,
    upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}`,
    requestTimeoutMs: 3000,
    allowedOrigins: ['http://localhost:*'],
  };
}

interface ProxyContext {
  port: number;
  server: ReturnType<typeof serve>;
  close(): Promise<void>;
}

async function startProxy(cfg: ProxyConfig): Promise<ProxyContext> {
  const app = createProxyApp(cfg);
  return new Promise((resolve) => {
    const server = serve(
      { fetch: app.fetch, port: 0, hostname: '127.0.0.1' },
      (info: AddressInfo) => {
        resolve({
          port: info.port,
          server,
          close: () => new Promise<void>((r) => {
            // Close all keep-alive connections first (Node.js 18.2+)
            if ('closeAllConnections' in server) {
              server.closeAllConnections();
            }
            server.close(() => r());
          }),
        });
      },
    );
  });
}

/** Helper to run a test against a dedicated (fresh) proxy instance. */
async function withFreshProxy(
  cfg: ProxyConfig,
  fn: (ctx: ProxyContext) => Promise<void>,
): Promise<void> {
  const ctx = await startProxy(cfg);
  try {
    await fn(ctx);
  } finally {
    await ctx.close();
  }
}

function pf(port: number, path: string, options?: RequestInit): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}${path}`, options);
}

/** Upstream requests for one route, ignoring probes fired by maybeRefreshUsage. */
function upstreamRequests(pathSuffix: string, method?: string): LogEntry[] {
  return mockControl.getRequestLog().filter(
    (entry) =>
      entry.url.includes(pathSuffix) && (method === undefined || entry.method === method),
  );
}

/** Chat completions only: usage refresh adds `GET /usage` probes to the log. */
function chatRequests(): LogEntry[] {
  return upstreamRequests('/chat/completions', 'POST');
}

/** Every request that reached the upstream mock, probes included. */
function allRequests(): LogEntry[] {
  return mockControl.getRequestLog();
}

// -----------------------------------------------------------------------
// Global — mock upstream runs once for the whole suite
// -----------------------------------------------------------------------

let mockUpstream: Server;
let mockControl: UpstreamControl;
let upstreamPort: number;

beforeAll(async () => {
  const mock = createMockUpstream();
  mockUpstream = mock.server;
  mockControl = mock.control;
  await new Promise<void>((resolve) => {
    mockUpstream.listen(0, '127.0.0.1', () => {
      upstreamPort = (mockUpstream.address() as AddressInfo).port;
      resolve();
    });
  });
});

afterAll(async () => {
  await new Promise<void>((resolve) => {
    // Close all keep-alive connections first (Node.js 18.2+)
    if ('closeAllConnections' in mockUpstream) {
      mockUpstream.closeAllConnections();
    }
    mockUpstream.close(() => resolve());
  });
});

beforeEach(() => {
  mockControl.reset();
});

// -----------------------------------------------------------------------
// 1. Health & Status
// -----------------------------------------------------------------------

// Order is the fixture: shared proxy state is exercised incrementally (healthy
// first, then a key disabled), so declaration order must be preserved.
describe('1. Health & Status', { shuffle: false }, () => {
  let proxy: ProxyContext;

  beforeAll(async () => {
    proxy = await startProxy(baseConfig(upstreamPort));
  });
  afterAll(async () => { await proxy.close(); });

  it('GET /health returns correct status and configuration', async () => {
    const res = await pf(proxy.port, '/health');
    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;

    expect(body.status).toBe('ok');
    expect(body.version).toBe(getVersion());
    expect(body.keyCount).toBe(2);
    expect(body.enabledCount).toBe(2);
    expect(body.disabledCount).toBe(0);
    expect(body.activeRequests).toBe(0);
    expect(body.circuitBreakerThreshold).toBe(3);
    expect(body.circuitBreakerCooldownMs).toBe(500);
    expect(typeof body.uptime).toBe('number');
  });

  it('health reports entitled keys (all of them by default)', async () => {
    const res = await pf(proxy.port, '/health');
    const body = await res.json() as { entitledCount: number; keyCount: number };
    expect(body.entitledCount).toBe(body.keyCount);
  });

  it('health reflects disabled keys', async () => {
    mockControl.setResponse(
      'Bearer sk-e2e-test-1111111111111111',
      401,
      JSON.stringify({ error: 'invalid key' }),
    );

    await pf(proxy.port, '/zen/go/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-4',
        messages: [{ role: 'user', content: 'hi' }],
        stream: false,
      }),
    });

    const health = await (await pf(proxy.port, '/health')).json() as Record<string, unknown>;
    expect(health.enabledCount).toBe(1);
    expect(health.disabledCount).toBe(1);
    expect(health.keyCount).toBe(2);
  });
});

// -----------------------------------------------------------------------
// 2. Models Endpoint
// -----------------------------------------------------------------------

describe('2. Models Endpoint', () => {
  let proxy: ProxyContext;

  beforeAll(async () => {
    proxy = await startProxy(baseConfig(upstreamPort));
  });
  afterAll(async () => { await proxy.close(); });
  beforeEach(() => {
    // The route caches upstream data for MODELS_WARM_BUFFER_MS. Start every
    // case cold so the assertions observe this case's upstream request.
    resetModelsFetcherState();
  });

  it('GET /zen/go/v1/models proxies to upstream and returns upstream data', async () => {
    const res = await pf(proxy.port, '/zen/go/v1/models');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/json');

    const body = await res.json() as Record<string, unknown>;
    expect(body.object).toBe('list');
    expect(Array.isArray(body.data)).toBe(true);

    const data = body.data as Array<{ id: string }>;
    // Upstream mock returns 2 models (gpt-4, gpt-3.5-turbo).
    expect(data.length).toBe(2);

    // Upstream mock IS called for this path now (proxy-through).
    const log = upstreamRequests('/zen/go/v1/models', 'GET');
    expect(log.length).toBeGreaterThanOrEqual(1);
  });

  it('models response reflects upstream model data', async () => {
    const res = await pf(proxy.port, '/zen/go/v1/models');
    const body = await res.json() as Record<string, unknown>;
    const models = body.data as Array<{ id: string }>;

    expect(models).toHaveLength(2);

    const ids = models.map((m) => m.id);
    expect(ids).toContain('gpt-4');
    expect(ids).toContain('gpt-3.5-turbo');

    // Each entry has required OpenAI-compatible fields.
    for (const m of models) {
      expect(m).toHaveProperty('id');
      expect((m as Record<string, unknown>).object).toBe('model');
      expect(m).toHaveProperty('created');
      expect(m).toHaveProperty('owned_by');
    }
  });
});

// -----------------------------------------------------------------------
// 3. Non-Streaming Requests
// -----------------------------------------------------------------------

describe('3. Non-Streaming Requests', () => {
  let proxy: ProxyContext;

  beforeAll(async () => {
    proxy = await startProxy(baseConfig(upstreamPort));
  });
  afterAll(async () => { await proxy.close(); });

  it('round-robin key rotation across multiple requests', async () => {
    // Dedicated proxy: this case asserts the very first requests of an
    // untouched rotation, so it cannot share a pool with other cases.
    await withFreshProxy(baseConfig(upstreamPort), async (proxy) => {
      const usedKeys: string[] = [];

      for (let i = 0; i < 4; i++) {
        const res = await pf(proxy.port, '/zen/go/v1/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: 'gpt-4',
            messages: [{ role: 'user', content: `msg-${i}` }],
            stream: false,
          }),
        });
        expect(res.status).toBe(200);
      }

      const log = chatRequests();
      expect(log.length).toBe(4);

      for (const entry of log) {
        usedKeys.push(entry.auth.replace('Bearer ', ''));
      }

      // Fresh proxy → rotation: key-1, key-2, key-1, key-2
      expect(usedKeys[0]).toBe('sk-e2e-test-1111111111111111');
      expect(usedKeys[1]).toBe('sk-e2e-test-2222222222222222');
      expect(usedKeys[2]).toBe('sk-e2e-test-1111111111111111');
      expect(usedKeys[3]).toBe('sk-e2e-test-2222222222222222');
    });
  });

  it('POST with stream:false returns chat completion', async () => {
    const res = await pf(proxy.port, '/zen/go/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-4',
        messages: [{ role: 'user', content: 'Hello' }],
        stream: false,
      }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/json');
    expect(res.headers.get('X-Custom')).toBe('chat-header');

    const body = await res.json() as Record<string, unknown>;
    expect(body.id).toBe('chatcmpl-e2e-test');
    expect(body.object).toBe('chat.completion');
    const choices = body.choices as Array<{ message: { content: string } }>;
    expect(choices[0].message.content).toBe('Hello world from mock');
  });

  it('forwards request headers correctly (Authorization replaced)', async () => {
    await pf(proxy.port, '/zen/go/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Custom-Fwd': 'should-be-present',
        Authorization: 'Bearer bad-key-should-be-overridden',
      },
      body: JSON.stringify({
        model: 'gpt-4',
        messages: [{ role: 'user', content: 'hi' }],
        stream: false,
      }),
    });

    const log = chatRequests();
    expect(log.length).toBe(1);
    expect(log[0].auth).not.toBe('Bearer bad-key-should-be-overridden');
    expect(log[0].auth).toMatch(/^Bearer sk-e2e-test-/);
  });
});

// -----------------------------------------------------------------------
// 4. Failover on Errors  — each test gets a fresh proxy
// -----------------------------------------------------------------------

describe('4. Failover on Errors', () => {
  function cfg() { return { ...baseConfig(upstreamPort), circuitBreakerThreshold: 10 }; }

  it('429 (KeyFault) triggers retry with next key', async () => {
    await withFreshProxy(cfg(), async (proxy) => {
      mockControl.setFailNextChat(1, 429, JSON.stringify({ error: 'rate limited' }));

      const res = await pf(proxy.port, '/zen/go/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'gpt-4',
          messages: [{ role: 'user', content: 'hi' }],
          stream: false,
        }),
      });

      expect(res.status).toBe(200);

      const log = chatRequests();
      expect(log.length).toBe(2);
      // Two different keys were used
      expect(log[0].auth).not.toBe(log[1].auth);
    });
  });

  it('500 (ServerFault) triggers retry with next key', async () => {
    await withFreshProxy(cfg(), async (proxy) => {
      mockControl.setFailNextChat(1, 500, JSON.stringify({ error: 'internal error' }));

      const res = await pf(proxy.port, '/zen/go/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'gpt-4',
          messages: [{ role: 'user', content: 'hi' }],
          stream: false,
        }),
      });

      expect(res.status).toBe(200);
      const log = chatRequests();
      expect(log.length).toBe(2);
      expect(log[0].auth).not.toBe(log[1].auth);
    });
  });

  it('all keys fail returns 502', async () => {
    await withFreshProxy(cfg(), async (proxy) => {
      mockControl.setDefaultResponse(500, JSON.stringify({ error: 'server error' }));

      const res = await pf(proxy.port, '/zen/go/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'gpt-4',
          messages: [{ role: 'user', content: 'hi' }],
          stream: false,
        }),
      });

      expect(res.status).toBe(502);
      const body = await res.json() as Record<string, unknown>;
      expect(body.error).toBe('Bad Gateway');
    });
  });

  it('400 (RequestFault) is not retried and key not penalised', async () => {
    await withFreshProxy(cfg(), async (proxy) => {
      mockControl.setDefaultResponse(400, JSON.stringify({ error: 'bad request' }));

      const res = await pf(proxy.port, '/zen/go/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'gpt-4',
          messages: [],
          stream: false,
        }),
      });

      expect(res.status).toBe(400);
      // Only 1 request — RequestFault does NOT trigger retry
      expect(chatRequests().length).toBe(1);

      // Key should NOT be penalised
      const health = await (await pf(proxy.port, '/health')).json() as Record<string, unknown>;
      expect(health.enabledCount).toBe(2);
    });
  });

  it('404 (RequestFault) is not retried', async () => {
    await withFreshProxy(cfg(), async (proxy) => {
      mockControl.setDefaultResponse(404, JSON.stringify({ error: 'not found' }));

      const res = await pf(proxy.port, '/zen/go/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'gpt-4',
          messages: [{ role: 'user', content: 'hi' }],
          stream: false,
        }),
      });

      expect(res.status).toBe(404);
      expect(chatRequests().length).toBe(1);
    });
  });

  it('401 (KeyFault) disables the key immediately and retries', async () => {
    await withFreshProxy(cfg(), async (proxy) => {
      mockControl.setFailNextChat(1, 401, JSON.stringify({ error: 'invalid key' }));

      const res = await pf(proxy.port, '/zen/go/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'gpt-4',
          messages: [{ role: 'user', content: 'hi' }],
          stream: false,
        }),
      });

      expect(res.status).toBe(200);

      // The key that got 401 should be disabled
      const health = await (await pf(proxy.port, '/health')).json() as Record<string, unknown>;
      expect(health.disabledCount).toBe(1);
      expect(health.enabledCount).toBe(1);
    });
  });
});

// -----------------------------------------------------------------------
// 5. Streaming Requests
// -----------------------------------------------------------------------

describe('5. Streaming Requests', () => {
  let proxy: ProxyContext;

  beforeAll(async () => {
    proxy = await startProxy(baseConfig(upstreamPort));
  });
  afterAll(async () => { await proxy.close(); });

  it('SSE chunks are passed through correctly', async () => {
    const res = await pf(proxy.port, '/zen/go/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-4',
        messages: [{ role: 'user', content: 'Hello' }],
        stream: true,
      }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/event-stream');

    const data = await collectStream(res);
    expect(data).toContain('data: {"choices":[{"delta":{"content":"Hello"}}]}');
    expect(data).toContain('data: {"choices":[{"delta":{"content":" world"}}]}');
    expect(data).toContain('data: [DONE]');
  });

  it('Content-Type is set to text/event-stream', async () => {
    const res = await pf(proxy.port, '/zen/go/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-4',
        messages: [{ role: 'user', content: 'Hello' }],
        stream: true,
      }),
    });

    expect(res.headers.get('content-type')).toBe('text/event-stream');
    expect(res.headers.get('cache-control')).toBe('no-cache');
    expect(res.headers.get('connection')).toBe('keep-alive');
  });

  it('asks for streamed usage and books the counts against the serving key', async () => {
    resetTokenUsage();
    mockControl.setStreamChunks([
      'data: {"choices":[{"delta":{"content":"Hello"}}],"usage":null}\n\n',
      'data: {"choices":[{"delta":{"content":" world"}}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}],'
        + '"usage":{"prompt_tokens":11,"completion_tokens":4,"total_tokens":15}}\n\n',
      'data: [DONE]\n\n',
    ]);

    const res = await pf(proxy.port, '/zen/go/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-4',
        messages: [{ role: 'user', content: 'Hello' }],
        stream: true,
      }),
    });
    expect(res.status).toBe(200);
    const keyLabel = res.headers.get('x-proxy-key-label') ?? '';
    await collectStream(res);

    // The proxy asked the upstream for the usage chunk itself...
    const sent = chatRequests().at(-1);
    const outbound = JSON.parse(sent?.body ?? '{}') as { stream_options?: unknown };
    expect(outbound.stream_options).toEqual({ include_usage: true });

    // ...and supplied the session id the upstream requires, since the client
    // (this test) never sent one.
    expect(String(sent?.headers['x-opencode-session'])).toMatch(/^[0-9a-f]{32}$/);

    // ...and recorded the tokens against the key that served the request.
    expect(getKeyTokenUsage().keys[keyLabel]).toMatchObject({
      requests: 1,
      promptTokens: 11,
      completionTokens: 4,
      totalTokens: 15,
    });
  });

  it('forwards a client-supplied session id verbatim', async () => {
    const res = await pf(proxy.port, '/zen/go/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-opencode-session': 'dsh-session-42' },
      body: JSON.stringify({
        model: 'gpt-4',
        messages: [{ role: 'user', content: 'Hello' }],
        stream: true,
      }),
    });
    await collectStream(res);

    const sent = chatRequests().at(-1);
    expect(sent?.headers['x-opencode-session']).toBe('dsh-session-42');
  });

  it('books non-streaming token usage from the response body', async () => {
    resetTokenUsage();

    const res = await pf(proxy.port, '/zen/go/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-4', messages: [{ role: 'user', content: 'Hello' }] }),
    });
    const keyLabel = res.headers.get('x-proxy-key-label') ?? '';
    await res.text();

    expect(getKeyTokenUsage().keys[keyLabel]).toMatchObject({
      requests: 1,
      promptTokens: 10,
      completionTokens: 3,
      totalTokens: 13,
    });
  });
});

// -----------------------------------------------------------------------
// 6. Mid-Stream Error Detection
// -----------------------------------------------------------------------

describe('6. Mid-Stream Error Detection', () => {
  let proxy: ProxyContext;

  beforeAll(async () => {
    proxy = await startProxy(baseConfig(upstreamPort));
  });
  afterAll(async () => { await proxy.close(); });

  it('error marker in stream triggers proxy_error event', async () => {
    mockControl.setStreamError(true);

    const res = await pf(proxy.port, '/zen/go/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-4',
        messages: [{ role: 'user', content: 'Hello' }],
        stream: true,
      }),
    });

    expect(res.status).toBe(200);
    const data = await collectStream(res);
    expect(data).toContain('proxy_error');
    expect(data).toContain('"type":"proxy_error"');
  });

  it('stream closes gracefully after mid-stream error', async () => {
    mockControl.setStreamError(true);

    const res = await pf(proxy.port, '/zen/go/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-4',
        messages: [{ role: 'user', content: 'Hello' }],
        stream: true,
      }),
    });

    const data = await collectStream(res);
    expect(typeof data).toBe('string');
    expect(data.length).toBeGreaterThan(0);
  });
});

// -----------------------------------------------------------------------
// 7. Circuit Breaker — each test gets a fresh proxy
// -----------------------------------------------------------------------

describe('7. Circuit Breaker', () => {
  function cfg() { return baseConfig(upstreamPort); }

  it('after threshold consecutive failures, key is disabled', async () => {
    await withFreshProxy(cfg(), async (proxy) => {
      // Make key-1 always return 500, key-2 always succeeds
      mockControl.setResponse(
        'Bearer sk-e2e-test-1111111111111111',
        500,
        JSON.stringify({ error: 'server fault' }),
      );

      // Send enough requests so key-1 crosses threshold
      // With threshold=3 and round-robin, every other request hits key-1
      // So 6 requests → 3 failures on key-1 → disabled
      for (let i = 0; i < 6; i++) {
        const res = await pf(proxy.port, '/zen/go/v1/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: 'gpt-4',
            messages: [{ role: 'user', content: `msg-${i}` }],
            stream: false,
          }),
        });
        expect(res.status).toBe(200);
      }

      const health = await (await pf(proxy.port, '/health')).json() as Record<string, unknown>;
      expect(health.disabledCount).toBe(1);
      expect(health.enabledCount).toBe(1);
    });
  });

  it('disabled key is skipped in round-robin', async () => {
    await withFreshProxy(cfg(), async (proxy) => {
      // First disable key-1
      mockControl.setResponse(
        'Bearer sk-e2e-test-1111111111111111',
        500,
        JSON.stringify({ error: 'server fault' }),
      );

      for (let i = 0; i < 6; i++) {
        await pf(proxy.port, '/zen/go/v1/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: 'gpt-4',
            messages: [{ role: 'user', content: `disable-${i}` }],
            stream: false,
          }),
        });
      }

      // Verify key-1 is disabled
      let health = await (await pf(proxy.port, '/health')).json() as Record<string, unknown>;
      expect(health.disabledCount).toBe(1);

      // Now make more requests — all should use key-2
      mockControl.reset();
      for (let i = 0; i < 3; i++) {
        await pf(proxy.port, '/zen/go/v1/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: 'gpt-4',
            messages: [{ role: 'user', content: `round-${i}` }],
            stream: false,
          }),
        });
      }

      const log = chatRequests();
      expect(log.length).toBe(3);
      for (const entry of log) {
        expect(entry.auth).toBe('Bearer sk-e2e-test-2222222222222222');
      }
    });
  });

  it('after cooldown period, key is re-enabled', async () => {
    await withFreshProxy(cfg(), async (proxy) => {
      // Disable key-1 via 401
      mockControl.setResponse(
        'Bearer sk-e2e-test-1111111111111111',
        401,
        JSON.stringify({ error: 'invalid' }),
      );

      await pf(proxy.port, '/zen/go/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'gpt-4',
          messages: [{ role: 'user', content: 'disable' }],
          stream: false,
        }),
      });

      let health = await (await pf(proxy.port, '/health')).json() as Record<string, unknown>;
      expect(health.disabledCount).toBe(1);

      // Wait for cooldown (500ms) — 3x margin for CI reliability
      const COOLDOWN_MARGIN = 3;
      await new Promise((r) => setTimeout(r, 500 * COOLDOWN_MARGIN));

      // Now both keys should be available
      mockControl.reset();
      const res = await pf(proxy.port, '/zen/go/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'gpt-4',
          messages: [{ role: 'user', content: 'after cooldown' }],
          stream: false,
        }),
      });
      expect(res.status).toBe(200);

      health = await (await pf(proxy.port, '/health')).json() as Record<string, unknown>;
      expect(health.disabledCount).toBe(0);
      expect(health.enabledCount).toBe(2);
    });
  });

});

// -----------------------------------------------------------------------
// 8. Request Timeout
// -----------------------------------------------------------------------

describe('8. Request Timeout', () => {
  let proxy: ProxyContext;

  beforeAll(async () => {
    const cfg = { ...baseConfig(upstreamPort), requestTimeoutMs: 1000 };
    proxy = await startProxy(cfg);
  });
  afterAll(async () => { await proxy.close(); });

  it('when upstream exceeds requestTimeoutMs, proxy returns 502', async () => {
    mockControl.setDelay(3000);

    const res = await pf(proxy.port, '/zen/go/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-4',
        messages: [{ role: 'user', content: 'timeout test' }],
        stream: false,
      }),
    });

    expect(res.status).toBe(502);
    const body = await res.json() as Record<string, unknown>;
    expect(body.error).toBe('Bad Gateway');
  }, 10000);

  it('timeout applies to streaming requests as well', async () => {
    mockControl.setDelay(3000);

    const res = await pf(proxy.port, '/zen/go/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-4',
        messages: [{ role: 'user', content: 'timeout stream' }],
        stream: true,
      }),
    });

    expect(res.status).toBe(502);
    const body = await res.json() as Record<string, unknown>;
    expect(body.error).toBe('Bad Gateway');
  }, 10000);
});

// -----------------------------------------------------------------------
// ECONNREFUSED — Upstream connection refused
// -----------------------------------------------------------------------

describe('Upstream connection refused', () => {
  it('returns 502 when upstream is unreachable', async () => {
    const ctx = await startProxy({
      ...baseConfig(upstreamPort),
      upstreamBaseUrl: 'https://127.0.0.1:59999',
      keys: [
        { label: 'key1', key: 'sk-test-key-12345678901234567890' },
        { label: 'key2', key: 'sk-test-key-22345678901234567890' },
      ],
    });

    const res = await pf(ctx.port, '/zen/go/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'test' }] }),
    });

    expect(res.status).toBe(502);
    const body = await res.json() as Record<string, unknown>;
    expect(body.error).toBe('Bad Gateway');

    await ctx.close();
  });
});

// -----------------------------------------------------------------------
// Streaming connection failover
// -----------------------------------------------------------------------

describe('Streaming connection failover', () => {
  it('retries with next key when first key returns 500', async () => {
    const ctx = await startProxy({
      ...baseConfig(upstreamPort),
      keys: [
        { label: 'key1', key: 'sk-test-key-12345678901234567890' },
        { label: 'key2', key: 'sk-test-key-22345678901234567890' },
      ],
    });

    // Make key1 return 500, key2 succeed via normal routing
    mockControl.setFailNextChat(1, 500);

    const res = await pf(ctx.port, '/zen/go/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messages: [{ role: 'user', content: 'test' }],
        stream: true,
      }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');

    // Read the stream to verify it completes
    const chunks = await collectStream(res);
    expect(chunks).toContain('data: [DONE]');

    await ctx.close();
  });
});

// -----------------------------------------------------------------------
// HEAD requests
// -----------------------------------------------------------------------

describe('HEAD requests', () => {
  it('handles HEAD method without body', async () => {
    const ctx = await startProxy(baseConfig(upstreamPort));

    const res = await pf(ctx.port, '/zen/go/v1/models', { method: 'HEAD' });

    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toBe(''); // HEAD should have no body

    await ctx.close();
  });
});

// -----------------------------------------------------------------------
// Rate limiter
// -----------------------------------------------------------------------

describe('Rate limiter', () => {
  it('returns 429 after 100 requests', async () => {
    const keys = Array.from({ length: 100 }, (_, i) => ({
      label: `key-${i + 1}`,
      key: `sk-e2e-test-${String(i + 1).padStart(10, '0')}-long`,
    }));
    const ctx = await startProxy({ ...baseConfig(upstreamPort), keys });

    // Send 100 requests (should all succeed)
    const requests = Array.from({ length: 100 }, () =>
      pf(ctx.port, '/zen/go/v1/models', { method: 'GET' }),
    );
    const responses = await Promise.all(requests);

    // All should be 200
    for (const res of responses) {
      expect(res.status).toBe(200);
    }

    // 101st request should be rate limited
    const res = await pf(ctx.port, '/zen/go/v1/models', { method: 'GET' });
    expect(res.status).toBe(429);

    await ctx.close();
  }, 30000); // 30s timeout for this slow test
});

// -----------------------------------------------------------------------
// GET on chat/completions path
// -----------------------------------------------------------------------

describe('GET on chat/completions path', () => {
  it('handles GET request without body', async () => {
    const ctx = await startProxy(baseConfig(upstreamPort));

    const res = await pf(ctx.port, '/zen/go/v1/chat/completions', { method: 'GET' });

    expect(res.status).toBe(200);

    await ctx.close();
  });
});

// -----------------------------------------------------------------------
// Malformed upstream responses
// -----------------------------------------------------------------------

describe('Malformed upstream responses', () => {
  it('handles non-JSON error response from upstream', async () => {
    const ctx = await startProxy(baseConfig(upstreamPort));

    // Mock upstream to return non-JSON error for every request
    mockControl.setDefaultResponse(500, 'Internal Server Error', { 'Content-Type': 'text/plain' });

    const res = await pf(ctx.port, '/zen/go/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'test' }] }),
    });

    expect(res.status).toBe(502); // Proxy returns 502 for upstream errors

    await ctx.close();
  });
});

// -----------------------------------------------------------------------
// 9. CORS
// -----------------------------------------------------------------------

describe('9. CORS', () => {
  let proxy: ProxyContext;

  beforeAll(async () => {
    proxy = await startProxy(baseConfig(upstreamPort));
  });
  afterAll(async () => { await proxy.close(); });

  it('requests from allowed origins succeed with CORS headers', async () => {
    const res = await pf(proxy.port, '/health', {
      headers: { Origin: 'http://localhost:3000' },
    });

    expect(res.headers.get('access-control-allow-origin')).toBe('http://localhost:3000');
    expect(res.headers.get('vary')).toContain('Origin');
  });

  it('requests from allowed origins (different port) succeed', async () => {
    const res = await pf(proxy.port, '/health', {
      headers: { Origin: 'http://localhost:9999' },
    });

    expect(res.headers.get('access-control-allow-origin')).toBe('http://localhost:9999');
  });

  it('requests from disallowed origins lack CORS headers', async () => {
    const res = await pf(proxy.port, '/health', {
      headers: { Origin: 'https://evil-site.com' },
    });

    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('preflight OPTIONS requests return proper CORS headers', async () => {
    const res = await pf(proxy.port, '/health', {
      method: 'OPTIONS',
      headers: {
        Origin: 'http://localhost:3000',
        'Access-Control-Request-Method': 'GET',
      },
    });

    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBe('http://localhost:3000');
    expect(res.headers.get('access-control-allow-methods')).toBeTruthy();
  });
});

// -----------------------------------------------------------------------
// 10. Config Validation
// -----------------------------------------------------------------------

describe('10. Config Validation', () => {
  it('invalid port falls back to default', () => {
    const cfg = validateConfig({
      port: -1,
      keys: [{ label: 't', key: 'sk-valid-key-1234567890123' }],
      upstreamBaseUrl: 'https://opencode.ai',
    });
    expect(cfg.port).toBe(3000);
  });

  it('invalid upstream URL falls back to default', () => {
    const cfg = validateConfig({
      upstreamBaseUrl: 'not-a-url',
      keys: [{ label: 't', key: 'sk-valid-key-1234567890123' }],
    });
    expect(cfg.upstreamBaseUrl).toBe('https://opencode.ai');
  });

  it('HTTP upstream URL falls back to default (HTTPS required)', () => {
    const cfg = validateConfig({
      upstreamBaseUrl: 'http://example.com',
      keys: [{ label: 't', key: 'sk-valid-key-1234567890123' }],
    });
    expect(cfg.upstreamBaseUrl).toBe('https://opencode.ai');
  });

  it('invalid API keys are filtered out', () => {
    const cfg = validateConfig({
      keys: [
        { label: 'valid', key: 'sk-valid-key-1234567890123456' },
        { label: 'short', key: 'sk-too-short' },
        { label: 'wrong-prefix', key: 'ak-invalid-prefix-1234567890' },
      ],
    });
    expect(cfg.keys).toHaveLength(1);
    expect(cfg.keys[0].label).toBe('valid');
  });

  it('missing keys throws error', () => {
    expect(() => validateConfig({ keys: [] })).toThrow('No valid API keys configured');
  });

  it('missing keys entirely throws error', () => {
    expect(() => validateConfig({})).toThrow('No valid API keys configured');
  });

  it('valid config passes through', () => {
    const cfg = validateConfig({
      port: 4000,
      host: '0.0.0.0',
      keys: [{ label: 'main', key: 'sk-valid-key-1234567890123456' }],
      circuitBreakerThreshold: 5,
      circuitBreakerCooldownMs: 10_000,
      upstreamBaseUrl: 'https://opencode.ai',
      requestTimeoutMs: 15_000,
      allowedOrigins: ['http://app.example.com'],
    });
    expect(cfg.port).toBe(4000);
    expect(cfg.host).toBe('0.0.0.0');
    expect(cfg.keys).toHaveLength(1);
    expect(cfg.circuitBreakerThreshold).toBe(5);
    expect(cfg.circuitBreakerCooldownMs).toBe(10_000);
    expect(cfg.requestTimeoutMs).toBe(15_000);
    expect(cfg.allowedOrigins).toEqual(['http://app.example.com']);
  });
});

// -----------------------------------------------------------------------
// 11. Concurrent Requests
// -----------------------------------------------------------------------

describe('11. Concurrent Requests', () => {
  let proxy: ProxyContext;

  beforeAll(async () => {
    const cfg = {
      ...baseConfig(upstreamPort),
      keys: [
        { label: 'key-1', key: 'sk-e2e-test-1111111111111111' },
        { label: 'key-2', key: 'sk-e2e-test-2222222222222222' },
        { label: 'key-3', key: 'sk-e2e-test-3333333333333333' },
        { label: 'key-4', key: 'sk-e2e-test-4444444444444444' },
        { label: 'key-5', key: 'sk-e2e-test-5555555555555555' },
        { label: 'key-6', key: 'sk-e2e-test-6666666666666666' },
      ],
    };
    proxy = await startProxy(cfg);
  });
  afterAll(async () => { await proxy.close(); });

  it('concurrent requests use multiple keys in rotation', async () => {
    const count = 6;

    const responses = await Promise.all(
      Array.from({ length: count }, (_, i) =>
        pf(proxy.port, '/zen/go/v1/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: 'gpt-4',
            messages: [{ role: 'user', content: `concurrent-msg-${i}` }],
            stream: false,
          }),
        }),
      ),
    );

    // All requests should succeed
    for (const res of responses) {
      expect(res.status).toBe(200);
    }

    const log = chatRequests();
    expect(log.length).toBe(count);

    // Verify at least 2 different keys were used (rotation happened)
    const usedKeys = new Set(log.map((entry) => entry.auth));
    expect(usedKeys.size).toBeGreaterThan(1);

    // Verify no single key handled more than 4 of the 6 requests
    const keyCounts = new Map<string, number>();
    for (const entry of log) {
      keyCounts.set(entry.auth, (keyCounts.get(entry.auth) || 0) + 1);
    }
    for (const count of keyCounts.values()) {
      expect(count).toBeLessThanOrEqual(4);
    }
  });

  it('concurrent requests all return valid chat completions', async () => {
    const responses = await Promise.all(
      Array.from({ length: 4 }, (_, i) =>
        pf(proxy.port, '/zen/go/v1/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: 'gpt-4',
            messages: [{ role: 'user', content: `msg-${i}` }],
            stream: false,
          }),
        }),
      ),
    );

    for (const res of responses) {
      expect(res.status).toBe(200);
      const body = await res.json() as Record<string, unknown>;
      expect(body.id).toBe('chatcmpl-e2e-test');
      const choices = body.choices as Array<{ message: { content: string } }>;
      expect(choices[0].message.content).toBe('Hello world from mock');
    }
  });
});

// -----------------------------------------------------------------------
// 12. Request Body Limits
// -----------------------------------------------------------------------

describe('12. Request Body Limits', () => {
  let proxy: ProxyContext;

  beforeAll(async () => {
    proxy = await startProxy(baseConfig(upstreamPort));
  });
  afterAll(async () => { await proxy.close(); });

  it('rejects request body larger than 10MB with 413', async () => {
    const largeBody = 'x'.repeat(11 * 1024 * 1024); // ~11MB — exceeds 10MB limit

    // A usage probe from an earlier case can land after mockControl.reset();
    // compare before and after so only this request is measured.
    const requestsBefore = allRequests().length;

    const res = await pf(proxy.port, '/zen/go/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-4',
        messages: [{ role: 'user', content: largeBody }],
        stream: false,
      }),
    });

    expect(res.status).toBe(413);
    const body = await res.json() as Record<string, unknown>;
    expect(body.error).toBe('Request body too large');

    // Verify this request was not forwarded to the upstream
    expect(allRequests().length).toBe(requestsBefore);
    expect(chatRequests().length).toBe(0);
  });

  it('accepts request body near but under 10MB limit', async () => {
    const bodyContent = 'y'.repeat(9 * 1024 * 1024); // ~9MB — under 10MB limit

    const res = await pf(proxy.port, '/zen/go/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-4',
        messages: [{ role: 'user', content: bodyContent }],
        stream: false,
      }),
    });

    expect(res.status).toBe(200);

    // Verify the request was forwarded
    const log = chatRequests();
    const matchingLogs = log.filter((entry) => entry.body.includes('yyyyy'));
    expect(matchingLogs.length).toBe(1);
  }, 30000);

});

// -----------------------------------------------------------------------
// 13. reasoning_effort sanitization (commandcode declares a whitelist)
// -----------------------------------------------------------------------

describe('13. reasoning_effort sanitization', () => {
  let proxy: ProxyContext;

  beforeAll(async () => {
    const cfg = baseConfig(upstreamPort);
    cfg.keys = [{ label: 'cc', key: `user_e2e-${'a'.repeat(24)}`, provider: 'commandcode' }];
    cfg.upstreams = { commandcode: `http://127.0.0.1:${upstreamPort}` };
    proxy = await startProxy(cfg);
  });
  afterAll(async () => { await proxy.close(); });

  it('rewrites the value upstream and warns with the decision', async () => {
    mockControl.setDefaultResponse(200, JSON.stringify({ choices: [] }));
    const warn = vi.spyOn(logger, 'warn');

    const res = await pf(proxy.port, '/zen/go/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'ds-v4-flash@commandcode',
        reasoning_effort: 'minimal',
        messages: [{ role: 'user', content: 'hi' }],
        stream: false,
      }),
    });

    expect(res.status).toBe(200);
    const forwarded = chatRequests();
    expect(forwarded.length).toBe(1);
    expect(JSON.parse(forwarded[0].body)).toMatchObject({
      model: 'ds-v4-flash',
      reasoning_effort: 'low',
    });
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: 'commandcode',
        model: 'ds-v4-flash@commandcode',
        from: 'minimal',
        to: 'low',
      }),
      'reasoning_effort not accepted upstream, adjusted',
    );
    warn.mockRestore();
  });
});

// -----------------------------------------------------------------------
// 14. Cross-provider failover when a provider rejects the model
// -----------------------------------------------------------------------

describe('14. cross-provider failover on an unsupported model', () => {
  const CC_KEY = `user_e2e-${'c'.repeat(24)}`;
  const OC_KEY = 'sk-e2e-test-1111111111111111';
  let proxy: ProxyContext;

  beforeAll(async () => {
    const cfg = baseConfig(upstreamPort);
    cfg.keys = [
      { label: 'cc', key: CC_KEY, provider: 'commandcode' },
      { label: 'oc', key: OC_KEY, provider: 'opencode-go' },
    ];
    cfg.upstreams = { commandcode: `http://127.0.0.1:${upstreamPort}` };
    proxy = await startProxy(cfg);
  });
  afterAll(async () => { await proxy.close(); });

  function chat(): Promise<Response> {
    return pf(proxy.port, '/zen/go/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'e2e-shared-model',
        messages: [{ role: 'user', content: 'hi' }],
        stream: false,
      }),
    });
  }

  // Regression: a 400 "not supported on this endpoint" from commandcode reached
  // the client although the opencode-go key could serve the model.
  it('retries on the other provider instead of returning the 400', async () => {
    mockControl.setResponse(
      `Bearer ${CC_KEY}`,
      400,
      JSON.stringify({ error: 'Model "e2e-shared-model" is not supported on this endpoint.' }),
    );
    // Two requests so at least one starts on commandcode.
    const statuses = [(await chat()).status, (await chat()).status];

    expect(statuses).toEqual([200, 200]);
    const auths = chatRequests().map((r) => r.auth);
    // Every request ends on opencode-go; commandcode was tried at least once.
    expect(auths.filter((a) => a === `Bearer ${OC_KEY}`).length).toBe(2);
    expect(auths.filter((a) => a === `Bearer ${CC_KEY}`).length).toBeGreaterThanOrEqual(1);
  });

  // Review finding: the failover must never leave the client worse off than
  // before it existed. When the fallback fails too, the original rejection
  // (actionable) wins over a generic 502/503.
  it('returns the original rejection when the fallback provider fails too', async () => {
    mockControl.setResponse(
      `Bearer ${CC_KEY}`,
      400,
      JSON.stringify({ error: 'Model "e2e-shared-model" is not supported on this endpoint.' }),
    );
    mockControl.setResponse(`Bearer ${OC_KEY}`, 502, JSON.stringify({ error: 'bad gateway' }));

    const responses = [await chat(), await chat()];

    expect(responses.map((r) => r.status)).toEqual([400, 400]);
    for (const res of responses) {
      expect(JSON.stringify(await res.json())).toContain('not supported on this endpoint');
    }
  });

  // Review finding: a 4xx from the fallback replaced the original rejection
  // (a ModelError 401 reads as a bad key to clients).
  it('keeps the original rejection when the fallback answers with another 4xx', async () => {
    mockControl.setResponse(
      `Bearer ${CC_KEY}`,
      400,
      JSON.stringify({ error: 'Model "e2e-shared-model" is not supported on this endpoint.' }),
    );
    mockControl.setResponse(`Bearer ${OC_KEY}`, 400, JSON.stringify({ error: 'MissingSessionID' }));

    // Find a request whose first upstream hit was commandcode.
    for (let i = 0; i < 2; i++) {
      const before = chatRequests().length;
      const res = await chat();
      if (chatRequests()[before].auth !== `Bearer ${CC_KEY}`) continue;
      expect(res.status).toBe(400);
      expect(JSON.stringify(await res.json())).toContain('not supported on this endpoint');
      return;
    }
    throw new Error('no request started on commandcode');
  });

  it('does not treat a parameter error as an unsupported model', async () => {
    mockControl.setDefaultResponse(400, JSON.stringify({ error: "Parameter 'tools' is not supported" }));

    const res = await chat();

    expect(res.status).toBe(400);
    expect(chatRequests().length).toBe(1);
  });

  it('still returns a generic 400 without retrying', async () => {
    mockControl.setDefaultResponse(400, JSON.stringify({ error: 'messages: invalid role' }));

    const res = await chat();

    expect(res.status).toBe(400);
    expect(chatRequests().length).toBe(1);
  });
});

// -----------------------------------------------------------------------
// 15. CommandCode session header
// -----------------------------------------------------------------------

describe('15. CommandCode session header', () => {
  let proxy: ProxyContext;

  beforeAll(async () => {
    const cfg = baseConfig(upstreamPort);
    cfg.keys = [{ label: 'cc', key: `user_e2e-${'d'.repeat(24)}`, provider: 'commandcode' }];
    cfg.upstreams = { commandcode: `http://127.0.0.1:${upstreamPort}` };
    proxy = await startProxy(cfg);
  });
  afterAll(async () => { await proxy.close(); });

  beforeEach(() => {
    mockControl.setDefaultResponse(200, JSON.stringify({ ok: true }));
  });

  function commandcodeChat(
    messages: unknown[],
    extraHeaders: Record<string, string> = {},
  ): Promise<Response> {
    return pf(proxy.port, '/zen/go/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...extraHeaders },
      body: JSON.stringify({
        model: 'ds-v4-flash@commandcode',
        messages,
        stream: false,
      }),
    });
  }

  function lastChatHeaders(): IncomingHttpHeaders {
    const sent = chatRequests().at(-1);
    expect(sent).toBeDefined();
    return sent!.headers;
  }

  it('sends a derived CommandCode-Session-Id and keeps it stable per conversation', async () => {
    const messages = [{ role: 'user', content: 'first conversation turn' }];
    expect((await commandcodeChat(messages)).status).toBe(200);
    const first = lastChatHeaders()['commandcode-session-id'];
    expect(String(first)).toMatch(/^[0-9a-f]{32}$/);

    expect((await commandcodeChat(messages)).status).toBe(200);
    expect(lastChatHeaders()['commandcode-session-id']).toBe(first);

    expect((await commandcodeChat([{ role: 'user', content: 'different first message' }])).status)
      .toBe(200);
    expect(lastChatHeaders()['commandcode-session-id']).not.toBe(first);
  });

  it('forwards a client CommandCode-Session-Id verbatim', async () => {
    const res = await commandcodeChat(
      [{ role: 'user', content: 'hi' }],
      { 'CommandCode-Session-Id': 'xyz' },
    );

    expect(res.status).toBe(200);
    expect(lastChatHeaders()['commandcode-session-id']).toBe('xyz');
  });

  it('copies a valid fallback header into CommandCode-Session-Id and forwards it intact', async () => {
    const res = await commandcodeChat(
      [{ role: 'user', content: 'hi' }],
      { 'x-session-id': 'abc' },
    );

    expect(res.status).toBe(200);
    const headers = lastChatHeaders();
    expect(headers['commandcode-session-id']).toBe('abc');
    expect(headers['x-session-id']).toBe('abc');
  });

  it('skips an invalid provider header and copies the next valid fallback', async () => {
    const res = await commandcodeChat(
      [{ role: 'user', content: 'hi' }],
      { 'CommandCode-Session-Id': 'null', 'x-session-id': 'abc' },
    );

    expect(res.status).toBe(200);
    const headers = lastChatHeaders();
    expect(headers['commandcode-session-id']).toBe('abc');
    expect(headers['x-session-id']).toBe('abc');
  });

  it.each([
    ['literal null', 'null'],
    ['over 256 chars', 'a'.repeat(300)],
    ['non-printable', 'bad\u00e9value'],
  ])('replaces an invalid client session value with a derived id (%s)', async (_label, value) => {
    const res = await commandcodeChat(
      [{ role: 'user', content: 'hi' }],
      { 'CommandCode-Session-Id': value },
    );

    expect(res.status).toBe(200);
    const headers = lastChatHeaders();
    expect(String(headers['commandcode-session-id'])).toMatch(/^[0-9a-f]{32}$/);
    expect(headers['commandcode-session-id']).not.toBe(value);
  });

  it('drops an invalid fallback session header instead of forwarding it', async () => {
    const res = await commandcodeChat(
      [{ role: 'user', content: 'hi' }],
      { 'x-session-id': 'null' },
    );

    expect(res.status).toBe(200);
    const headers = lastChatHeaders();
    expect(String(headers['commandcode-session-id'])).toMatch(/^[0-9a-f]{32}$/);
    expect(headers['x-session-id']).toBeUndefined();
  });

  it('prefers a specific fallback header over a generic one', async () => {
    const res = await commandcodeChat(
      [{ role: 'user', content: 'hi' }],
      { 'agent-session-id': 'specific', 'session_id': 'generic' },
    );

    expect(res.status).toBe(200);
    expect(lastChatHeaders()['commandcode-session-id']).toBe('specific');
  });

  it('derives a stable CommandCode-Session-Id for Anthropic-format /v1/messages', async () => {
    const post = () => pf(proxy.port, '/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'ds-v4-flash@commandcode',
        max_tokens: 16,
        messages: [{ role: 'user', content: 'hi from messages' }],
      }),
    });
    const lastMessagesHeaders = (): IncomingHttpHeaders => {
      const sent = mockControl.getRequestLog()
        .filter((entry) => entry.url.endsWith('/provider/v1/messages'))
        .at(-1);
      expect(sent).toBeDefined();
      return sent!.headers;
    };

    expect((await post()).status).toBe(200);
    const first = lastMessagesHeaders()['commandcode-session-id'];
    expect(String(first)).toMatch(/^[0-9a-f]{32}$/);

    expect((await post()).status).toBe(200);
    expect(lastMessagesHeaders()['commandcode-session-id']).toBe(first);
  });

  it('derives distinct ids for Responses API string inputs', async () => {
    const post = (input: string) => pf(proxy.port, '/v1/responses', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'ds-v4-flash@commandcode', input, stream: false }),
    });
    const lastResponsesHeaders = (): IncomingHttpHeaders => {
      const sent = mockControl.getRequestLog()
        .filter((entry) => entry.url.endsWith('/provider/v1/responses'))
        .at(-1);
      expect(sent).toBeDefined();
      return sent!.headers;
    };

    expect((await post('first responses input')).status).toBe(200);
    const first = lastResponsesHeaders()['commandcode-session-id'];
    expect(String(first)).toMatch(/^[0-9a-f]{32}$/);

    expect((await post('second responses input')).status).toBe(200);
    expect(lastResponsesHeaders()['commandcode-session-id']).not.toBe(first);
  });
});
