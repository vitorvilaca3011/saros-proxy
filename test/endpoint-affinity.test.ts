/**
 * endpoint-affinity.test.ts — Regression for #173: in a mixed pool, a model
 * must not be routed to a provider that serves it on another endpoint only.
 * CommandCode lists claude-* on /messages alone, so a chat/completions request
 * sent there is a 400 that is neither retried nor failed over.
 *
 * Catalogs are module state, loaded once in `beforeAll`.
 */
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { createProxyApp } from '../src/proxy.js';
import { commandcodeProvider } from '../src/providers/commandcode.js';
import { opencodeGoProvider } from '../src/providers/opencode-go.js';
import type { ProxyConfig } from '../src/config.js';

const MODEL = 'claude-haiku-5-5';
const REQUESTS = 4;

const config: ProxyConfig = {
  port: 0,
  host: '127.0.0.1',
  upstreamBaseUrl: 'https://opencode.ai',
  requestTimeoutMs: 30_000,
  circuitBreakerThreshold: 3,
  circuitBreakerCooldownMs: 60_000,
  allowedOrigins: ['*'],
  keys: [
    { label: 'cc', key: 'user_cc-key-abcdefghijklmnop', provider: 'commandcode' },
    { label: 'oc', key: 'sk-oc-key-abcdefghijklmnop', provider: 'opencode-go' },
  ],
};

beforeAll(async () => {
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const data = String(input).includes('/provider/v1/models')
      ? [{ id: MODEL, supported_endpoints: ['/messages'] }]
      : [{ id: MODEL }];
    return new Response(JSON.stringify({ data }), { status: 200 });
  });
  await commandcodeProvider.fetchCatalog();
  await opencodeGoProvider.fetchCatalog();
  fetchMock.mockRestore();
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** Send several requests through a mixed pool; return the providers that served them. */
async function servingProviders(path: string, stream: boolean): Promise<Set<string | null>> {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
    stream
      ? new Response('data: [DONE]\n\n', {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        })
      : new Response('{"ok":true}', { status: 200 }),
  );
  const app = createProxyApp(config);
  const providers = new Set<string | null>();
  for (let i = 0; i < REQUESTS; i++) {
    const res = await app.request(path, {
      method: 'POST',
      body: JSON.stringify({ model: MODEL, stream, messages: [{ role: 'user', content: 'hi' }] }),
      headers: { 'content-type': 'application/json' },
    });
    expect(res.status).toBe(200);
    providers.add(res.headers.get('x-proxy-provider'));
    await res.text();
  }
  return providers;
}

describe('endpoint-aware provider routing (#173)', () => {
  it.each([
    ['/v1/chat/completions', false],
    ['/v1/chat/completions', true],
    ['/zen/go/v1/chat/completions', false],
    ['/v1/responses', false],
  ])('%s (stream=%s) keeps a messages-only model off CommandCode', async (path, stream) => {
    expect(await servingProviders(path, stream)).toEqual(new Set(['opencode-go']));
  });

  it.each(['/v1/messages', '/v1/messages/count_tokens'])(
    '%s rotates across both providers',
    async (path) => {
      expect(await servingProviders(path, false)).toEqual(
        new Set(['commandcode', 'opencode-go']),
      );
    },
  );
});
