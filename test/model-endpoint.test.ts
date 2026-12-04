/**
 * model-endpoint.test.ts — `modelEndpointOf` maps a request path to the
 * completion endpoint it targets, which provider routing uses to keep a
 * model off a provider that serves it on another endpoint only.
 */
import { describe, it, expect } from 'vitest';
import { modelEndpointOf } from '../src/providers/types.js';

describe('modelEndpointOf', () => {
  it.each([
    ['/v1/chat/completions', '/chat/completions'],
    ['/zen/go/v1/chat/completions', '/chat/completions'],
    ['/v1/messages', '/messages'],
    ['/v1/responses', '/responses'],
  ])('maps %s to %s', (path, endpoint) => {
    expect(modelEndpointOf(path)).toBe(endpoint);
  });

  it('ignores a suffix after the endpoint', () => {
    expect(modelEndpointOf('/v1/chat/completions/stream')).toBe('/chat/completions');
  });

  it.each(['/zen/go/v1/models', '/health'])('returns undefined for non-completion route %s', (path) => {
    expect(modelEndpointOf(path)).toBeUndefined();
  });

  it('does not treat /v1beta as a /v1 segment', () => {
    expect(modelEndpointOf('/v1beta/chat/completions')).toBeUndefined();
  });
});
