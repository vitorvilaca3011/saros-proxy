/**
 * affinity-routing.test.ts — Tests for model→provider affinity routing
 * (mixed-provider key pools) and the @provider suffix routing shim.
 */
import { describe, it, expect } from 'vitest';
import {
  createProxyState,
  selectKeyForRequest,
  failoverRequest,
  failoverAfterModelRejection,
  modelRejectionScope,
  markKeyFailed,
  type ProxyState,
} from '../src/proxy-logic.js';
import {
  parseProviderSuffix,
  stripProviderSuffix,
  resolveUpstreamUrl,
} from '../src/proxy.js';
import { getProvider } from '../src/providers/index.js';
import { bareModelName, annotateName } from '../src/cli/harness-models.js';
import type { ProxyConfig } from '../src/config.js';

describe('rotation-width annotation', () => {
  it('normalizes vendor ids to bare names', () => {
    expect(bareModelName('deepseek/deepseek-v4-flash')).toBe('deepseek-v4-flash');
    expect(bareModelName('GLM-5')).toBe('glm-5');
    expect(bareModelName('gpt_5_mini')).toBe('gpt-5-mini');
  });

  it('annotates names with the serving-key count', () => {
    expect(annotateName('DeepSeek V4 Flash', 3)).toBe('DeepSeek V4 Flash (3)');
    expect(annotateName('Claude Sonnet 5', 1)).toBe('Claude Sonnet 5 (1)');
    expect(annotateName('No keys model', 0)).toBe('No keys model');
  });

  it('omits the suffix when the serving-key count is unknown', () => {
    expect(annotateName('DeepSeek V4 Flash', null)).toBe('DeepSeek V4 Flash');
  });
});

/** Two-key mixed pool: opencode-go + commandcode. */
function makeMixedState(affinity?: ProxyState['affinityResolver']): ProxyState {
  const state = createProxyState([
    { label: 'oc', key: 'sk-opencode-key-000000', provider: 'opencode-go' },
    { label: 'cc', key: 'user_commandcode-key-000000', provider: 'commandcode' },
  ]);
  state.affinityResolver = affinity;
  return state;
}

describe('provider suffix routing helpers', () => {
  it('parses a trailing @provider suffix', () => {
    expect(parseProviderSuffix('claude-opus-5@commandcode')).toBe('commandcode');
    expect(parseProviderSuffix('vendor/model@commandcode')).toBe('commandcode');
  });

  it('returns null when there is no suffix', () => {
    expect(parseProviderSuffix('glm-5')).toBeNull();
    expect(parseProviderSuffix('a@b@c')).toBe('c'); // last segment wins
    expect(parseProviderSuffix('@leading')).toBeNull();
    expect(parseProviderSuffix(undefined)).toBeNull();
  });

  it('strips the suffix for upstream forwarding', () => {
    expect(stripProviderSuffix('claude-opus-5@commandcode')).toBe('claude-opus-5');
    expect(stripProviderSuffix('glm-5')).toBe('glm-5');
  });
});

describe('affinity-aware key selection', () => {
  it('without a resolver or modelId, picks any key (legacy behavior)', () => {
    const state = makeMixedState();
    const snap = selectKeyForRequest(state, 'r1', 'claude-opus-5');
    expect(snap).not.toBeNull();
  });

  it('excludes providers that definitively reject the model', () => {
    // claude-opus-5: commandcode yes, opencode-go no (no claude in its catalog)
    const state = makeMixedState((provider, modelId) => {
      if (modelId !== 'claude-opus-5') return 'maybe';
      return provider === 'commandcode' ? 'yes' : 'no';
    });
    const snap = selectKeyForRequest(state, 'r1', 'claude-opus-5');
    expect(snap?.provider).toBe('commandcode');
  });

  it('shared models (both yes) rotate across ALL serving keys', () => {
    // deepseek-v4-flash: both providers claim it → the round-robin must
    // alternate between the two keys instead of monopolizing one.
    const state = makeMixedState(() => 'yes');
    const seen = new Set<string>();
    for (let i = 0; i < 4; i++) {
      const snap = selectKeyForRequest(state, 'rr-' + i, 'deepseek-v4-flash');
      if (snap) seen.add(snap.provider);
    }
    expect(seen.size).toBe(2);
  });

  it('falls back to any provider when the preferred pool is busy', () => {
    const state = makeMixedState((provider, modelId) =>
      modelId === 'claude-opus-5' && provider === 'commandcode' ? 'yes' : 'maybe',
    );
    // Occupy the commandcode key with another request
    selectKeyForRequest(state, 'other-req', 'claude-opus-5');
    // This request must still get a key (opencode-go fallback), not null
    const snap = selectKeyForRequest(state, 'r1', 'claude-opus-5');
    expect(snap).not.toBeNull();
  });

  it('no provider claiming the model → any key qualifies', () => {
    const state = makeMixedState(() => 'no');
    const snap = selectKeyForRequest(state, 'r1', 'glm-5');
    expect(snap).not.toBeNull();
  });
});

describe('provider pin (@provider) key selection', () => {
  /**
   * Mirrors the live catalogs: the resolver sees the raw id, suffix included,
   * so no catalog recognises it. Before the fix every provider answered 'no'
   * for a pinned bare id and the filter excluded the whole pool (503).
   */
  const catalogLike = (provider: string, modelId: string): 'yes' | 'no' | 'maybe' => {
    if (modelId.includes('@')) return 'no';
    const bare = modelId.split('/').pop() ?? modelId;
    if (bare === 'claude-opus-5') return provider === 'commandcode' ? 'yes' : 'no';
    return 'yes';
  };

  it('pins a bare model id to the named provider', () => {
    const state = makeMixedState(catalogLike);
    const snap = selectKeyForRequest(state, 'pin-cc', 'deepseek-v4.1-flash@commandcode');
    expect(snap?.provider).toBe('commandcode');
  });

  it('pins the inverse provider on a bare id', () => {
    const state = makeMixedState(catalogLike);
    const snap = selectKeyForRequest(state, 'pin-oc', 'deepseek-v4.1-flash@opencode-go');
    expect(snap?.provider).toBe('opencode-go');
  });

  it('keeps slash-carrying ids working under a pin', () => {
    const state = makeMixedState(catalogLike);
    const snap = selectKeyForRequest(state, 'pin-slash', 'deepseek/deepseek-v4-flash-fast@opencode-go');
    expect(snap?.provider).toBe('opencode-go');
  });

  it('honours the pin even when the catalog rejects the model', () => {
    // The pin is an explicit user instruction and providerForKey routes to the
    // pinned upstream unconditionally, so selection must match it. Whether the
    // provider can actually serve the model is the upstream's call — and its
    // error is far more useful than a generic 503.
    const state = makeMixedState(catalogLike);
    const snap = selectKeyForRequest(state, 'pin-exclusive', 'claude-opus-5@opencode-go');
    expect(snap?.provider).toBe('opencode-go');
  });

  it('returns null when the pinned provider has no key in the pool', () => {
    const state = makeMixedState(catalogLike);
    expect(selectKeyForRequest(state, 'pin-unknown', 'deepseek-v4.1-flash@other-provider')).toBeNull();
  });

  it('keeps the pin during failover instead of crossing providers', () => {
    const state = makeMixedState(catalogLike);
    const first = selectKeyForRequest(state, 'fo-1', 'glm-5@opencode-go');
    expect(first?.provider).toBe('opencode-go');

    // The pinned provider only has one key here; failing over must not reach
    // for the commandcode key that cannot serve the pinned upstream.
    expect(failoverRequest(state, 'fo-1')).toBeNull();
  });

  it('returns null, not a fallback, when every pinned key is out', () => {
    const state = makeMixedState(catalogLike);
    markKeyFailed(state, 'oc', 'KeyFault');

    expect(selectKeyForRequest(state, 'pin-out', 'glm-5@opencode-go')).toBeNull();
  });

  it('keeps cross-provider rotation when no pin is given', () => {
    const state = makeMixedState(catalogLike);
    const seen = new Set<string>();
    for (let i = 0; i < 4; i++) {
      const snap = selectKeyForRequest(state, `free-${i}`, 'deepseek-v4.1-flash');
      if (snap) seen.add(snap.provider);
    }
    expect(seen.size).toBe(2);
  });
});

describe('suffix-routed upstream resolution', () => {
  const baseConfig: ProxyConfig = {
    port: 3000,
    host: '127.0.0.1',
    keys: [],
    circuitBreakerThreshold: 3,
    circuitBreakerCooldownMs: 60_000,
    upstreamBaseUrl: 'https://opencode.ai',
    upstreams: {},
    requestTimeoutMs: 30_000,
    allowedOrigins: [],
  };

  it('commandcode provider remaps canonical prefix', () => {
    const cc = getProvider('commandcode')!;
    const url = resolveUpstreamUrl(baseConfig, cc, '/zen/go/v1/chat/completions');
    expect(url).toBe('https://api.commandcode.ai/provider/v1/chat/completions');
  });

  it('opencode-go provider keeps the canonical prefix', () => {
    const og = getProvider('opencode-go')!;
    const url = resolveUpstreamUrl(baseConfig, og, '/zen/go/v1/chat/completions');
    expect(url).toBe('https://opencode.ai/zen/go/v1/chat/completions');
  });
});

describe('cross-provider failover on an unsupported model', () => {
  const NOT_SUPPORTED = '{"error":"Model \\"deepseek-v4.1-flash\\" is not supported on this endpoint."}';

  it.each([
    [400, NOT_SUPPORTED, 'provider'],
    [400, '{"error":{"code":"unsupported_model"}}', 'provider'],
    [401, '{"type":"ModelError","message":"Model gpt-x is not supported"}', 'provider'],
    [404, 'The model `x` is not supported', 'provider'],
    [400, 'Model "qwen3:32b" is not supported on this endpoint.', 'provider'],
    [403, '{"error":{"code":"MODEL_NOT_IN_PLAN"}}', 'key'],
    [400, '{"error":"Invalid JSON body"}', null],
    [400, '{"error":"Parameter \'tools\' is not supported"}', null],
    [400, '{"error":"image input not supported"}', null],
    [422, '{"error":{"code":"unsupported_model"}}', 'provider'],
    [400, '{"model":"deepseek-v4.1-flash","error":"Parameter \'tools\' is not supported"}', null],
    [400, 'Model x: tools are not supported', null],
    [400, "This model's image input is not supported", null],
    [402, '{"error":{"code":"unsupported_model"}}', null],
    [422, '{"error":"messages: required"}', null],
    [500, NOT_SUPPORTED, null],
  ])('modelRejectionScope(%i, %s) → %s', (status, body, expected) => {
    expect(modelRejectionScope(status, body)).toBe(expected);
  });

  /** commandcode first in rotation, a second commandcode key, then opencode-go. */
  function makeState(): ProxyState {
    return createProxyState([
      { label: 'cc', key: 'user_commandcode-key-000000', provider: 'commandcode' },
      { label: 'cc2', key: 'user_commandcode-key-000002', provider: 'commandcode' },
      { label: 'oc', key: 'sk-opencode-key-000000', provider: 'opencode-go' },
    ]);
  }

  // Regression: commandcode answered 400 "not supported on this endpoint" and the
  // request fault went straight to the client while opencode-go could serve it.
  it('skips every key of the rejecting provider', () => {
    const state = makeState();
    expect(selectKeyForRequest(state, 'r1', 'deepseek-v4.1-flash')?.label).toBe('cc');
    expect(failoverAfterModelRejection(state, 'r1', 'provider')?.label).toBe('oc');
    // A later failover (e.g. 5xx on oc) must not return to the rejecting provider.
    expect(failoverRequest(state, 'r1')).toBeNull();
  });

  it('trusts the upstream over a catalog that ruled the other provider out', () => {
    const state = makeState();
    state.affinityResolver = (provider) => (provider === 'commandcode' ? 'yes' : 'no');
    expect(selectKeyForRequest(state, 'r1', 'deepseek-v4.1-flash')?.label).toBe('cc');
    expect(failoverAfterModelRejection(state, 'r1', 'provider')?.label).toBe('oc');
    // Affinity filter (commandcode only) AND rejected providers (not commandcode): nothing left.
    expect(failoverRequest(state, 'r1')).toBeNull();
  });

  it('MODEL_NOT_IN_PLAN skips only the key: the same provider stays eligible', () => {
    const state = makeState();
    selectKeyForRequest(state, 'r1', 'deepseek-v4.1-flash');
    expect(failoverAfterModelRejection(state, 'r1', 'key')?.label).toBe('cc2');
  });

  it('prefers providers the catalog accepts before the ones it ruled out', () => {
    const state = createProxyState([
      { label: 'a', key: 'sk-a-key-000000000000', provider: 'p1' },
      { label: 'b', key: 'sk-b-key-000000000000', provider: 'p2' },
      { label: 'c', key: 'sk-c-key-000000000000', provider: 'p3' },
    ]);
    state.affinityResolver = (provider) => (provider === 'p2' ? 'no' : 'maybe');
    expect(selectKeyForRequest(state, 'r1', 'm')?.label).toBe('a');
    expect(failoverAfterModelRejection(state, 'r1', 'provider')?.label).toBe('c');
  });

  it('a pinned request may still try another key of its provider on MODEL_NOT_IN_PLAN', () => {
    const state = makeState();
    selectKeyForRequest(state, 'r1', 'deepseek-v4.1-flash@commandcode');
    expect(failoverAfterModelRejection(state, 'r1', 'key')?.label).toBe('cc2');
  });

  it('keeps the request context when no other provider has a key', () => {
    const state = createProxyState([
      { label: 'cc', key: 'user_commandcode-key-000000', provider: 'commandcode' },
      { label: 'cc2', key: 'user_commandcode-key-000002', provider: 'commandcode' },
    ]);
    selectKeyForRequest(state, 'r1', 'deepseek-v4.1-flash');
    expect(failoverAfterModelRejection(state, 'r1', 'provider')).toBeNull();
    expect(selectKeyForRequest(state, 'r1')?.label).toBe('cc');
  });

  it('never leaves a pinned provider', () => {
    const state = makeState();
    selectKeyForRequest(state, 'r1', 'deepseek-v4.1-flash@commandcode');
    expect(failoverAfterModelRejection(state, 'r1', 'provider')).toBeNull();
    expect(selectKeyForRequest(state, 'r1')?.label).toBe('cc');
  });

  it('returns null for an unknown request', () => {
    expect(failoverAfterModelRejection(makeState(), 'missing', 'provider')).toBeNull();
  });
});
