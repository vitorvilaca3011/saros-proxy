/**
 * proxy.ts — Hono HTTP proxy app. Saros predicts account exhaustion and cycles between accounts.
 *
 * Routes /zen/go/v1/* requests to the upstream API with automatic key
 * selection, circuit-breaker failover, and streaming pass-through.
 */

import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { rateLimiter } from 'hono-rate-limiter';
import type { Context } from 'hono';
import crypto from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  createProxyState,
  selectKeyForRequest,
  failoverRequest,
  failoverAfterModelRejection,
  modelRejectionScope,
  completeRequest,
  markKeyFailed,
  markKeySucceeded,
  classifyHttpError,
  describeKeys,
  type ProxyState,
  type KeySnapshot,
  type ErrorType,
  type KeyFailureInfo,
  type KeyFailureReason,
  type KeyHealthReport,
} from './proxy-logic.js';
import { getSarosDir, type ProxyConfig } from './config.js';
import { getVersion } from './version.js';
import { logger, maskKey } from './logger.js';
import { redactSecrets } from './log-redact.js';
import {
  MAX_BODY_SIZE,
  MAX_RETRIES,
  RATE_LIMIT_WINDOW_MS,
  RATE_LIMIT_MAX,
} from './constants.js';
import { getModelsList } from './models-fetcher.js';
import { maybeRefreshUsage } from './usage-client.js';
import { recordModelRequest } from './model-stats.js';
import { recordKeyTokens } from './token-usage.js';
import { getProvider, modelEndpointOf } from './providers/index.js';
import type { KeyProvider, ProviderId } from './providers/index.js';
import {
  createRecentRequestBuffer,
  isDebugBufferEnabled,
  type RecentRequestBuffer,
  type RecentRequestEntry,
} from './debug-buffer.js';

/** Canonical client-facing chat route prefix (the opencode-go shape). */
const CANONICAL_CHAT_BASE = '/zen/go/v1';

/**
 * HTTP statuses whose responses must carry no body. The Fetch spec rejects a
 * non-null body for these, so a 204/205/304 from the upstream would otherwise
 * turn into a thrown Response and a 502.
 */
const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([204, 205, 304]);

/**
 * Resolve the upstream URL for one attempt: per-provider base URL + path
 * remapping. Clients always speak canonical saros routes (/zen/go/v1/<rest>,
 * the opencode-go shape); requests routed to a provider with a different
 * chat surface get the prefix remapped (e.g. /provider/v1 for commandcode).
 */
export function resolveUpstreamUrl(config: ProxyConfig, provider: KeyProvider, path: string): string {
  const base = (config.upstreams?.[provider.id] ?? (provider.id === 'opencode-go' ? config.upstreamBaseUrl : provider.baseUrl))
    .replace(/\/+$/, '');
  if (provider.chatBasePath === CANONICAL_CHAT_BASE) {
    return buildUpstreamUrl(base, path);
  }
  const remapped = path.startsWith(CANONICAL_CHAT_BASE)
    ? provider.chatBasePath + path.slice(CANONICAL_CHAT_BASE.length)
    : path;
  return buildUpstreamUrl(base, remapped);
}

/**
 * Extract a provider-suffix routing hint from a model id
 * (e.g. 'claude-…@commandcode' → 'commandcode'). Returns null when absent.
 */
export function parseProviderSuffix(modelId: string | undefined): string | null {
  if (!modelId) return null;
  const at = modelId.lastIndexOf('@');
  if (at <= 0 || at === modelId.length - 1) return null;
  return modelId.slice(at + 1);
}

/** Strip the @provider routing suffix from a model id for upstream forwarding. */
export function stripProviderSuffix(modelId: string): string {
  const at = modelId.lastIndexOf('@');
  return at > 0 ? modelId.slice(0, at) : modelId;
}

function generateRequestId(): string {
  return crypto.randomUUID();
}

/**
 * Relative folder name for `SAROS_CAPTURE_4XX` diagnostics. Literal: no
 * request, response or header value can reach it.
 */
const CAPTURE_DIR_NAME = 'captures';

/** Disambiguates captures that land in the same millisecond. */
let captureSequence = 0;

/**
 * Opt-in diagnostics: when SAROS_CAPTURE_4XX=1, write the full request
 * context of every upstream 4xx to <saros config dir>/captures/ so
 * provider-side errors (role validation, plan gating) can be replayed and
 * debugged. Never enabled by default — bodies may contain user content.
 */
function captureFailedRequest(ctx: RetryContext, status: number, errorBody: string): void {
  if (process.env.SAROS_CAPTURE_4XX !== '1') return;
  if (status < 400 || status >= 500) return;
  try {
    // Path = saros config dir + literal folder name. Nothing network-derived
    // reaches this expression, so a capture stays under the user's config dir.
    const dir = join(getSarosDir(), CAPTURE_DIR_NAME);
    mkdirSync(dir, { recursive: true });
    // Filename = timestamp + monotonic sequence. The request id is kept in
    // the JSON payload instead, so no request-derived byte ever selects the
    // path, and `wx` refuses a pre-created file.
    captureSequence += 1;
    const file = join(dir, `${Date.now()}-${captureSequence}.json`);
    const payload = JSON.stringify(
      {
        ts: new Date().toISOString(),
        requestId: ctx.requestId,
        status,
        method: ctx.method,
        path: ctx.path,
        model: ctx.modelId ?? null,
        kind: ctx.kind,
        upstreamError: errorBody.slice(0, 2000),
        requestBody: ctx.bodyText.slice(0, 100_000),
      },
      null,
      2,
    );
    // Opt-in diagnostic (SAROS_CAPTURE_4XX=1), not a general sink: the target
    // is always <saros config dir>/captures/<timestamp>-<counter>.json, so no
    // network-derived value selects the path. The file is created with mode
    // 0600 and flag 'wx', which fails on a pre-existing file instead of
    // following or overwriting it.
    writeFileSync(file, payload, { encoding: 'utf-8', mode: 0o600, flag: 'wx' });
    logger.warn({ requestId: ctx.requestId, file }, 'captured failing request (SAROS_CAPTURE_4XX)');
  } catch {
    // diagnostics must never break the proxy
  }
}

/**
 * Resolve the model id to send upstream for one attempt. An '@provider'
 * suffix is saros's routing shim and is always stripped; on top of that —
 * pinned or not — when the serving provider names the same model differently
 * (bare name matches its catalog under a vendor-prefixed id, e.g.
 * 'deepseek-v4-flash' → 'deepseek/deepseek-v4-flash' on commandcode), the
 * provider's native id is used so the upstream recognizes it. Without the
 * rewrite a pinned short name reached commandcode as-is and was answered with
 * a 400 unsupported_model, which is a request fault: no retry, straight to
 * the client.
 *
 * Returns the id to forward when it differs from the model saros received
 * (the stripped id for a pinned model), null when no rewrite is needed.
 */
function targetModelId(modelId: string | undefined, provider: KeyProvider): string | null {
  if (!modelId) return null;
  const pinned = parseProviderSuffix(modelId) !== null;
  const stripped = pinned ? stripProviderSuffix(modelId) : modelId;
  const bare = stripped.split('/').pop() ?? modelId;
  const native = provider.resolveNativeId?.(bare.toLowerCase());
  if (native && native !== stripped) return native;
  return pinned ? stripped : null;
}

/** Outbound body plus the session id saros must add when the client sent none. */
export interface OutboundRequest {
  bodyText: string;
  /**
   * Value for `provider.sessionHeader` when saros had to derive one; absent
   * when the client supplied a value forwarded verbatim upstream.
   */
  sessionId?: string;
  /**
   * Set when `reasoning_effort` (or `reasoning.effort`) had to be rewritten
   * for the provider's whitelist; `to: null` means the field was removed.
   * Returned instead of logged so this function stays pure — the caller logs.
   */
  effortAdjusted?: { from: string; to: string | null };
}

/** Client effort vocabulary mapped onto the closest whitelisted tier. */
const EFFORT_ALIASES: Readonly<Record<string, string>> = {
  none: 'off',
  false: 'off',
  disabled: 'off',
  minimal: 'low',
  minimum: 'low',
  ultra: 'max',
};

/**
 * Canonical form of one effort value, or null when the upstream has no
 * equivalent. Whitelisted values are lowercased/trimmed onto themselves;
 * known aliases map onto a supported tier only when that tier is whitelisted
 * (mapping `minimal` onto an absent `low` would recreate the 400); anything
 * else is dropped.
 */
function normalizeEffort(value: string, allowed: readonly string[]): string | null {
  const normalized = value.trim().toLowerCase();
  if (allowed.includes(normalized)) return normalized;
  const alias = EFFORT_ALIASES[normalized];
  return alias && allowed.includes(alias) ? alias : null;
}

/**
 * Rewrite the effort fields in place for a provider that declared its
 * accepted vocabulary. Handles both wire shapes (`reasoning_effort` and
 * `reasoning.effort`). Returns the first real adjustment, if any.
 */
function sanitizeReasoningEffort(
  parsed: Record<string, unknown>,
  allowed: readonly string[],
): { from: string; to: string | null } | undefined {
  const targets: Array<[Record<string, unknown>, string]> = [[parsed, 'reasoning_effort']];
  const reasoning = parsed.reasoning;
  if (typeof reasoning === 'object' && reasoning !== null && !Array.isArray(reasoning)) {
    targets.push([reasoning as Record<string, unknown>, 'effort']);
  }
  let adjusted: { from: string; to: string | null } | undefined;
  for (const [container, field] of targets) {
    const raw = container[field];
    if (typeof raw !== 'string') continue;
    const next = normalizeEffort(raw, allowed);
    if (next === raw) continue;
    if (next === null) delete container[field];
    else container[field] = next;
    adjusted ??= { from: raw, to: next };
  }
  return adjusted;
}

/** Upper bound for the conversation seed hashed into a session id. */
const MAX_SESSION_SEED_LENGTH = 4_000;

/** True for a messages or input item whose role is 'user'. */
function isUserMessage(value: unknown): boolean {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && 'role' in value && value.role === 'user';
}

/**
 * Conversation identity seed built from the request body. Preference order:
 *  1. `prompt_cache_key` (OpenAI): the strongest conversation identity a
 *     client can put in the body.
 *  2. First user message in `messages` (chat/completions, messages API).
 *  3. Responses API `input`: a string is used as-is; an array takes its first
 *     user item, or its first two items when no user item exists.
 *  4. First two `messages` entries (existing fallback for system-only bodies).
 *
 * The system prompt is deliberately excluded: harnesses rewrite it on every
 * turn (timestamps, injected context), which would change the id per request.
 * A `previous_response_id` with a short `input` (for example only a
 * `function_call_output`) does not identify a conversation: every turn carries
 * only the new delta, so the derived id changes per request. In that mode the
 * client must send a session header (see resolveClientSessionId) or a stable
 * `prompt_cache_key` to keep one id for the whole conversation.
 */
function conversationSeed(parsed: Record<string, unknown>): string {
  const promptCacheKey = parsed.prompt_cache_key;
  if (typeof promptCacheKey === 'string' && promptCacheKey) return promptCacheKey;

  const messages: unknown[] = Array.isArray(parsed.messages) ? parsed.messages : [];
  const firstUser = messages.find(isUserMessage);
  if (firstUser !== undefined) return JSON.stringify(firstUser);

  const input = parsed.input;
  if (typeof input === 'string' && input) return input;
  if (Array.isArray(input)) {
    const firstInputUser = input.find(isUserMessage);
    if (firstInputUser !== undefined) return JSON.stringify(firstInputUser);
    if (input.length > 0) return JSON.stringify(input.slice(0, 2));
  }

  return JSON.stringify(messages.slice(0, 2));
}

/**
 * Stable conversation fingerprint. The same conversation maps to the same id
 * on every request, so upstream routing and prompt caching stay coherent,
 * while a different conversation gets a different id. Hash shape:
 * `${modelId}\n<seed>`, truncated to 32 hex.
 */
function conversationSessionId(parsed: Record<string, unknown>, modelId: string | undefined): string {
  const seed = conversationSeed(parsed).slice(0, MAX_SESSION_SEED_LENGTH);
  return crypto
    .createHash('sha256')
    .update(`${modelId ?? String(parsed.model ?? '')}\n${seed}`)
    .digest('hex')
    .slice(0, 32);
}

/**
 * Provider session-id contract: 1..256 printable ASCII characters
 * (0x20..0x7e), and not the literal "null"/"undefined" some clients
 * stringify from a missing value. Applied only to providers that declare
 * `clientSessionHeaders` (CommandCode); anything else is ignored so saros
 * derives a valid id instead of forwarding garbage upstream
 * (CommandCode: 400 `session_id_required`).
 */
function isValidSessionValue(value: string | undefined): value is string {
  if (!value) return false;
  if (value.length > 256) return false;
  if (value === 'null' || value === 'undefined') return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) return false;
  }
  return true;
}

/**
 * First valid client header among the provider's session header and its
 * documented fallback headers (Headers.get is case-insensitive). Invalid and
 * empty values are skipped so a later valid fallback still wins; providers
 * that do not declare `clientSessionHeaders` (OpenCode-Go) forward the first
 * non-empty value verbatim.
 */
function resolveClientSessionId(headers: Headers, provider: KeyProvider): string | undefined {
  if (!provider.sessionHeader) return undefined;
  const fallbacks = provider.clientSessionHeaders;
  if (fallbacks === undefined) {
    const value = headers.get(provider.sessionHeader);
    return value === null || value === '' ? undefined : value;
  }
  const names = [provider.sessionHeader, ...fallbacks];
  for (const name of names) {
    const value = headers.get(name);
    if (value === null || value === '') continue;
    if (isValidSessionValue(value)) return value;
  }
  return undefined;
}

/**
 * Prepare the outbound body for one attempt in a single JSON pass:
 *  - rewrite the model id for the serving provider (see targetModelId);
 *  - ask for streamed token usage (`stream_options.include_usage`) on chat
 *    completions, unless the client set the option itself — an explicit
 *    `false` is respected, otherwise the upstream may withhold the final
 *    usage chunk and per-key token accounting goes blind;
 *  - normalize `reasoning_effort` to the serving provider's vocabulary when
 *    it declares one (see sanitizeReasoningEffort) — gateways answer 400 for
 *    a value they don't know, with no retry;
 *  - derive a conversation session id when the provider needs one and the
 *    client sent no valid id (see conversationSessionId).
 *
 * The original text is returned untouched when nothing changes (or the body
 * isn't a JSON object), so most requests pay no re-serialization.
 */
export function prepareOutboundRequest(
  bodyText: string,
  modelId: string | undefined,
  provider: KeyProvider,
  options: { wantsStreamUsage: boolean; clientSessionId?: string },
): OutboundRequest {
  const parsed = parseJsonBody(bodyText).value;
  if (!parsed) return { bodyText };
  let changed = false;

  const target = targetModelId(modelId, provider);
  if (target && target !== parsed.model && typeof parsed.model === 'string') {
    parsed.model = target;
    changed = true;
  }

  if (options.wantsStreamUsage && provider.supportsStreamUsage) {
    const streamOptions = parsed.stream_options;
    const existing = typeof streamOptions === 'object' && streamOptions !== null && !Array.isArray(streamOptions)
      ? (streamOptions as Record<string, unknown>)
      : undefined;
    if (existing?.include_usage !== true && existing?.include_usage !== false) {
      parsed.stream_options = { ...existing, include_usage: true };
      changed = true;
    }
  }

  const effortAdjusted = provider.reasoningEfforts
    ? sanitizeReasoningEffort(parsed, provider.reasoningEfforts)
    : undefined;
  if (effortAdjusted) changed = true;

  const rawClientSessionId = options.clientSessionId;
  const clientSessionId = provider.clientSessionHeaders !== undefined
    ? (isValidSessionValue(rawClientSessionId) ? rawClientSessionId : undefined)
    : (rawClientSessionId || undefined);
  const sessionId = provider.sessionHeader && !clientSessionId
    ? conversationSessionId(parsed, modelId)
    : undefined;

  return {
    bodyText: changed ? JSON.stringify(parsed) : bodyText,
    sessionId,
    effortAdjusted,
  };
}

/**
 * Provider for a key snapshot. Suffix-routed requests (​@provider model ids)
 * pin the provider; otherwise the key's configured provider decides.
 *
 * The credential prefix is deliberately not re-inferred here: `key.provider`
 * is normalized from config (an explicit `provider:` wins over the prefix) and
 * it is what selection filters on. Routing on a different signal sent a key
 * declared `provider: commandcode` through the OpenCode-Go URL.
 */
function providerForKey(key: KeySnapshot, modelId?: string): KeyProvider {
  const suffixProvider = parseProviderSuffix(modelId);
  if (suffixProvider) {
    const pinned = getProvider(suffixProvider as ProviderId);
    if (pinned) return pinned;
  }
  return getProvider(key.provider as ProviderId) ?? getProvider('opencode-go')!;
}

// Augment Hono's ContextVariableMap for @hono/node-server remote address
declare module 'hono' {
  interface ContextVariableMap {
    remote: { address: string };
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Fetch with configurable timeout using AbortController.
 * Returns 504 Gateway Timeout response if the request times out.
 */
async function fetchWithTimeout(
  url: string,
  options: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal,
    });
    clearTimeout(timeoutId);
    return response;
  } catch (err) {
    clearTimeout(timeoutId);
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw new TimeoutError('Request timed out');
    }
    throw err;
  }
}

class TimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TimeoutError';
  }
}

/**
 * Build upstream URL from base + request path.
 */
export function buildUpstreamUrl(base: string, path: string): string {
  // Strip trailing slash from base, ensure leading slash on path
  const normalizedBase = base.replace(/\/+$/, '');
  const normalizedPath = path.startsWith('/') ? path : '/' + path;
  // Reject path traversal attempts
  if (normalizedPath.includes('..')) {
    throw new Error('Path traversal detected');
  }
  return normalizedBase + normalizedPath;
}

/**
 * Clean headers for upstream forwarding: remove hop-by-hop headers,
 * pre-existing Authorization, content-length (the forwarded body may be
 * rewritten — model-id aliasing / suffix strip — so a stale content-length
 * makes the upstream wait for bytes that never arrive; undici recomputes it
 * from the real body), and Expect (undici refuses any `Expect` header with
 * UND_ERR_NOT_SUPPORTED; the body travels with the content-length it
 * computes, so no upstream ever waits on a 100-continue).
 */
export function buildUpstreamHeaders(
  incoming: Headers,
  bearerToken: string,
): Headers {
  const headers = new Headers();
  for (const [key, value] of incoming) {
    const lower = key.toLowerCase();
    if (
      lower === 'host' ||
      lower === 'connection' ||
      lower === 'keep-alive' ||
      lower === 'proxy-authenticate' ||
      lower === 'proxy-authorization' ||
      lower === 'te' ||
      lower === 'transfer-encoding' ||
      lower === 'upgrade' ||
      lower === 'authorization' ||
      lower === 'content-length' ||
      // undici rejects any Expect header (UND_ERR_NOT_SUPPORTED), which turns
      // every 100-continue client into a 502. Drop it; content-length is set
      // from the real body below.
      lower === 'expect'
    ) {
      continue;
    }
    headers.set(key, value);
  }
  headers.set('Authorization', `Bearer ${bearerToken}`);
  return headers;
}

/**
 * Clean headers for downstream (client) response: strip hop-by-hop headers,
 * security-sensitive headers, internal debug headers, and content-length
 * (the Response constructor recalculates content-length automatically).
 */
export function buildDownstreamHeaders(upstreamHeaders: Headers): Headers {
  const headers = new Headers();
  for (const [key, value] of upstreamHeaders) {
    const lower = key.toLowerCase();
    if (
      // Hop-by-hop headers (RFC 7230 §6.1)
      lower === 'connection' ||
      lower === 'keep-alive' ||
      lower === 'proxy-authenticate' ||
      lower === 'proxy-authorization' ||
      lower === 'te' ||
      lower === 'trailer' ||
      lower === 'transfer-encoding' ||
      lower === 'upgrade' ||
      // Security-sensitive
      lower === 'set-cookie' ||
      // Body is already decoded: Node fetch transparently gunzips upstream
      // responses, so forwarding content-encoding would make clients try to
      // decompress plain text (found live against api.commandcode.ai).
      lower === 'content-encoding' ||
      // The forwarded body may be rewritten (model-id aliasing/suffix strip),
      // so a forwarded content-length can disagree with the actual body and
      // hang the upstream waiting for missing bytes (found live). Undici
      // recomputes content-length from the real body.
      lower === 'content-length' ||
      // Internal debug
      lower === 'x-request-id' ||
      // Response constructor recalculates content-length
      lower === 'content-length'
    ) {
      continue;
    }
    headers.set(key, value);
  }
  return headers;
}

/**
 * Check if a request body indicates streaming mode.
 */
export function isStreamingRequest(bodyText: string): boolean {
  try {
    const parsed = JSON.parse(bodyText);
    return parsed.stream === true;
  } catch {
    return false;
  }
}

interface ParsedJsonBody {
  /** Object payload; null for empty, malformed or valid non-object JSON. */
  value: Record<string, unknown> | null;
  /** True only when a non-empty body failed JSON.parse. */
  malformed: boolean;
}

/**
 * Parse a body once and expose both results. The request path needs the
 * malformed flag (JSON content-type rejection) and the object payload
 * (streaming detection, model tracking); parsing a 10 MB body twice is waste.
 */
function parseJsonBody(bodyText: string): ParsedJsonBody {
  if (!bodyText) return { value: null, malformed: false };
  try {
    const parsed = JSON.parse(bodyText) as unknown;
    const value = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
    return { value, malformed: false };
  } catch {
    return { value: null, malformed: true };
  }
}

// ---------------------------------------------------------------------------
// Upstream forwarding with failover
// ---------------------------------------------------------------------------

type RequestKind = 'standard' | 'streaming';

type SuccessHandler = (
  response: Response,
  state: ProxyState,
  requestId: string,
  keyLabel: string,
  /** Provider that actually served the request (routed key, not model suffix). */
  provider: ProviderId,
) => Promise<Response>;

interface RetryContext {
  state: ProxyState;
  requestId: string;
  config: ProxyConfig;
  method: string;
  path: string;
  incomingHeaders: Headers;
  bodyText: string;
  kind: RequestKind;
  /** Model id parsed from the request body (for affinity routing); optional. */
  modelId?: string;
  onSuccess: SuccessHandler;
  /** Epoch ms when the request entered the retry loop (for durationMs). */
  startedAt: number;
  /** Provider of the last selected key — the upstream actually called. */
  lastProvider?: string;
  /** Zero-based attempt currently running. */
  attempt: number;
  /** In-memory access buffer; absent when SAROS_DEBUG_BUFFER=0. */
  recentRequests?: RecentRequestBuffer;
  /** Attempt budget of the retry loop. */
  maxRetries: number;
  /** Key already chosen for the next attempt (failover after a model rejection). */
  nextKey?: KeySnapshot;
  /**
   * First upstream model rejection. When the failover it triggered does not
   * succeed, the client gets this error — never worse off than without it.
   */
  rejection?: { status: number; body: string };
}

type AttemptResult =
  | { kind: 'done'; response: Response }
  | { kind: 'retry'; lastError: Error | null };

/**
 * Shared retry loop for both streaming and non-streaming requests.
 * Handles key selection, failover, error classification, and retry logic.
 * Delegates the success-path response construction to `ctx.onSuccess`.
 */
async function executeWithRetry(opts: {
  state: ProxyState;
  requestId: string;
  config: ProxyConfig;
  method: string;
  path: string;
  incomingHeaders: Headers;
  bodyText: string;
  kind: RequestKind;
  modelId?: string;
  onSuccess: SuccessHandler;
  maxRetries: number;
  recentRequests?: RecentRequestBuffer;
}): Promise<Response> {
  const ctx: RetryContext = {
    state: opts.state,
    requestId: opts.requestId,
    config: opts.config,
    method: opts.method,
    path: opts.path,
    incomingHeaders: opts.incomingHeaders,
    bodyText: opts.bodyText,
    kind: opts.kind,
    modelId: opts.modelId,
    onSuccess: opts.onSuccess,
    startedAt: Date.now(),
    attempt: 0,
    recentRequests: opts.recentRequests,
    maxRetries: opts.maxRetries,
  };

  let lastError: Error | null = null;

  for (let attempt = 0; attempt < opts.maxRetries; attempt++) {
    const result = await executeSingleAttempt(attempt, ctx);
    if (result.kind === 'done') return result.response;
    lastError = result.lastError;
  }

  return ctx.rejection
    ? buildRejectionResponse(ctx, ctx.rejection)
    : handleAllRetriesFailed(ctx, opts.maxRetries, lastError);
}

async function executeSingleAttempt(attempt: number, ctx: RetryContext): Promise<AttemptResult> {
  ctx.attempt = attempt;
  const key = pickKey(ctx, attempt);
  if (!key) {
    const response = ctx.rejection
      ? buildRejectionResponse(ctx, ctx.rejection)
      : buildNoKeysResponse(ctx, attempt);
    return { kind: 'done', response };
  }

  logKeyAttempt(ctx.requestId, key, attempt, ctx.kind);
  // Per-attempt upstream: keys may be mixed-provider within one failover chain.
  // Suffix-routed models (@provider) pin the provider and lose the suffix
  // in the forwarded body; the upstream never sees saros's routing shim.
  const provider = providerForKey(key, ctx.modelId);
  ctx.lastProvider = provider.id;
  logger.debug(
    {
      evt: 'key.selected',
      requestId: ctx.requestId,
      keyLabel: key.label,
      provider: provider.id,
      attempt,
      pinned: Boolean(parseProviderSuffix(ctx.modelId)),
    },
    'key selected',
  );
  const upstreamUrl = resolveUpstreamUrl(ctx.config, provider, ctx.path);
  const sessionHeader = provider.sessionHeader;
  const clientSessionId = resolveClientSessionId(ctx.incomingHeaders, provider);
  const prepared = ctx.bodyText
    ? prepareOutboundRequest(ctx.bodyText, ctx.modelId, provider, {
        // `stream_options` is a Chat Completions field — never inject it into
        // other streaming surfaces (e.g. the Responses API).
        wantsStreamUsage: ctx.kind === 'streaming' && ctx.path.endsWith('/chat/completions'),
        clientSessionId,
      })
    : { bodyText: ctx.bodyText };
  // A client id taken from a fallback header (e.g. x-session-id) is also
  // written to provider.sessionHeader so the required header is always
  // present and the upstream does not depend on its own fallback lookup. The
  // original fallback header is still forwarded verbatim by
  // buildUpstreamHeaders; a client value for provider.sessionHeader itself is
  // rewritten with the same value.
  const sessionId = prepared.sessionId ?? clientSessionId;
  if (sessionHeader) {
    logger.debug(
      {
        requestId: ctx.requestId,
        provider: provider.id,
        source: prepared.sessionId ? 'derived' : clientSessionId ? 'client' : 'none',
      },
      'session id resolved',
    );
  }
  if (prepared.effortAdjusted) {
    logger.warn(
      {
        requestId: ctx.requestId,
        provider: provider.id,
        model: ctx.modelId,
        from: prepared.effortAdjusted.from,
        to: prepared.effortAdjusted.to,
      },
      'reasoning_effort not accepted upstream, adjusted',
    );
  }
  const fetchOptions = buildFetchOptions({
    method: ctx.method,
    bodyText: prepared.bodyText,
    kind: ctx.kind,
    incomingHeaders: ctx.incomingHeaders,
    bearerToken: key.key,
    provider,
    sessionId,
  });

  const attemptStarted = Date.now();
  try {
    const response = await fetchWithTimeout(upstreamUrl, fetchOptions, ctx.config.requestTimeoutMs);
    // Null-body statuses (204/205/304) are successful responses even though
    // `ok` is false for 304; they must reach the success handler, which builds
    // the bodyless Response the Fetch spec requires.
    if (response.ok || NULL_BODY_STATUSES.has(response.status)) {
      logger.info(
        {
          evt: 'upstream.response',
          requestId: ctx.requestId,
          keyLabel: key.label,
          provider: provider.id,
          status: response.status,
          durationMs: Date.now() - attemptStarted,
          stream: ctx.kind === 'streaming',
        },
        'upstream response',
      );
      recordKeySuccess(ctx.state, key.label, ctx.requestId);
      completeRequest(ctx.state, ctx.requestId, true);
      const downstream = await ctx.onSuccess(response, ctx.state, ctx.requestId, key.label, provider.id);
      // Logged after the success handler: if it throws, the request retries and
      // this is not a completed request (the retry path logs its own outcome).
      // The downstream status is what the client saw — the streaming handler
      // synthesizes a 502 when the upstream 2xx carried no body.
      logRequestComplete(ctx, downstream.status, key.label);
      return { kind: 'done', response: downstream };
    }
    return await handleUpstreamErrorResponse(response, ctx, key, attemptStarted);
  } catch (err) {
    return handleNetworkError(err, ctx, key);
  }
}

function pickKey(ctx: RetryContext, attempt: number): KeySnapshot | null {
  if (ctx.nextKey) {
    const key = ctx.nextKey;
    ctx.nextKey = undefined;
    return key;
  }
  return attempt === 0
        ? selectKeyForRequest(ctx.state, ctx.requestId, ctx.modelId, ctx.path)
    : failoverRequest(ctx.state, ctx.requestId);
}

function buildFetchOptions(opts: {
  method: string;
  bodyText: string;
  kind: RequestKind;
  incomingHeaders: Headers;
  bearerToken: string;
  provider?: KeyProvider;
  /**
   * Value for `provider.sessionHeader`: the client's valid id (from the
   * header itself or copied from a fallback) or a derived conversation id.
   */
  sessionId?: string;
}): RequestInit & { duplex?: 'half' } {
  const headers = buildUpstreamHeaders(opts.incomingHeaders, opts.bearerToken);
  // Provider-specific identity headers (e.g. CommandCode CLI headers)
  if (opts.provider?.extraUpstreamHeaders) {
    for (const [name, value] of Object.entries(opts.provider.extraUpstreamHeaders())) {
      headers.set(name, value);
    }
  }
  // Some upstreams require a stable per-conversation session id and reject
  // requests without one (OpenCode Go: 400 MissingSessionID; CommandCode:
  // 400 session_id_required). Drop invalid session headers before writing the
  // resolved id: under the validated contract (CommandCode) a fallback value
  // such as "null" must not reach upstream even alongside a valid/derived
  // primary header. OpenCode-Go has no contract and a non-empty client value
  // is written back unchanged below.
  const sessionHeader = opts.provider?.sessionHeader;
  if (sessionHeader) {
    for (const name of [sessionHeader, ...(opts.provider?.clientSessionHeaders ?? [])]) {
      const value = headers.get(name);
      if (value !== null && !isValidSessionValue(value)) headers.delete(name);
    }
    if (opts.sessionId) headers.set(sessionHeader, opts.sessionId);
  }
  const options: RequestInit & { duplex?: 'half' } = { method: opts.method, headers };
  if (!opts.bodyText) return options;
  // Node.js fetch requires `duplex: 'half'` when body is a stream or string
  // that may be streamed. TypeScript's DOM RequestInit lacks this field.
  if (opts.kind === 'standard' && (opts.method === 'GET' || opts.method === 'HEAD')) return options;
  options.body = opts.bodyText;
  options.duplex = 'half';
  return options;
}

async function handleUpstreamErrorResponse(
  response: Response,
  ctx: RetryContext,
  key: KeySnapshot,
  attemptStarted: number,
): Promise<AttemptResult> {
  const errorBody = await response.text();
  const errorType = classifyHttpError(response.status, errorBody);
  logUpstreamError(ctx.requestId, key, response.status, errorType, errorBody, ctx.kind, Date.now() - attemptStarted);
  captureFailedRequest(ctx, response.status, errorBody);

  if (errorType === 'RequestFault') {
    const next = failoverOnModelRejection(ctx, key, response.status, errorBody);
    if (next) return next;
    if (ctx.rejection) return { kind: 'done', response: buildRejectionResponse(ctx, ctx.rejection) };
    // Client error — don't retry, don't penalise the key
    completeRequest(ctx.state, ctx.requestId, false);
    logRequestComplete(ctx, response.status, key.label);
    return { kind: 'done', response: buildClientErrorResponse(response.status, errorBody, ctx.requestId) };
  }

  // KeyFault or ServerFault — penalise the key and retry
  recordKeyFailure(ctx.state, key.label, errorType, ctx.requestId, {
    status: response.status,
    body: errorBody,
  });
  const lastError = ctx.kind === 'standard'
    ? new Error(`Upstream error ${response.status}: ${redactSecrets(errorBody).slice(0, 200)}`)
    : null;
  return { kind: 'retry', lastError };
}

/**
 * The upstream refused the model (not the request): retry on a key that may
 * serve it — another provider, or another key of the same provider for plan
 * gating — when one exists and the attempt budget allows. The rejecting key
 * is not penalised; it still serves its other models.
 */
function failoverOnModelRejection(
  ctx: RetryContext,
  key: KeySnapshot,
  status: number,
  errorBody: string,
): AttemptResult | null {
  const scope = modelRejectionScope(status, errorBody);
  if (!scope || ctx.attempt + 1 >= ctx.maxRetries) return null;
  const next = failoverAfterModelRejection(ctx.state, ctx.requestId, scope);
  if (!next) return null;
  logger.warn(
    { requestId: ctx.requestId, model: ctx.modelId, from: key.label, to: next.label, scope, status },
    'model refused upstream, failing over',
  );
  ctx.rejection ??= { status, body: errorBody };
  ctx.nextKey = next;
  return { kind: 'retry', lastError: null };
}

/** The failover after a model rejection did not succeed: return that rejection. */
function buildRejectionResponse(ctx: RetryContext, rejection: { status: number; body: string }): Response {
  const lastKeyLabel = ctx.state.activeRequests.get(ctx.requestId)?.currentKey?.label ?? null;
  completeRequest(ctx.state, ctx.requestId, false);
  logRequestComplete(ctx, rejection.status, lastKeyLabel);
  return buildClientErrorResponse(rejection.status, rejection.body, ctx.requestId);
}

function handleNetworkError(err: unknown, ctx: RetryContext, key: KeySnapshot): AttemptResult {
  const lastError = err instanceof Error ? err : new Error(String(err));
  // Timeouts / connection errors are shared-upstream failures, not per-key
  // faults: penalising them disabled every key during upstream hangs and
  // locked the proxy into "all keys unavailable" until cooldown expired.
  if (lastError instanceof TimeoutError) {
    logTimeout(ctx.requestId, key, ctx.config.requestTimeoutMs, ctx.kind);
  } else {
    logNetworkError(ctx.requestId, key, err, ctx.kind);
  }
  markKeyFailed(ctx.state, key.label, 'NetworkFault');
  return { kind: 'retry', lastError };
}

/** Human explanation for each reason a key can be out of rotation. */
const FAILURE_CAUSES: Record<KeyFailureReason, string> = {
  auth: 'a key was rejected upstream (401): revoked or rotated, or it does not serve this model',
  quota: 'the account is out of credit or quota for this provider',
  rate_limit: 'the upstream rate-limited the key (429) — it retries after the cooldown',
  server: 'the upstream returned 5xx or broke the stream',
};

/** Why a key cannot serve a request, in the 503/502 vocabulary. */
function unavailableState(report: KeyHealthReport): UnavailableKey['state'] {
  if (report.disabledByConfig) return 'disabled_by_config';
  if (!report.entitled) return 'not_entitled';
  return 'disabled';
}

/**
 * Keys that cannot serve a request right now, with the reason and the upstream
 * message. Labels are already public; the credential is never included.
 * `enabled=false` and `consecutiveFailures >= threshold` are the same state —
 * the circuit breaker flips `enabled` when the counter reaches it.
 */
function unavailableKeyReports(state: ProxyState, onlyLabels?: string[]): UnavailableKey[] {
  const now = Date.now();
  return describeKeys(state, now)
    .filter((report) => !report.enabled || !report.entitled)
    .filter((report) => !onlyLabels || onlyLabels.includes(report.label))
    .map((report) => {
      const lastError = state.keys.find((k) => k.label === report.label)?.lastError ?? null;
      return {
        label: report.label,
        provider: report.provider,
        state: unavailableState(report),
        reason: report.lastError?.reason ?? null,
        lastStatus: report.lastError?.status ?? null,
        disabledAt: report.disabledAt,
        retryAfterMs: report.retryAfterMs,
        detail: lastError?.detail ?? null,
      };
    });
}

/** One key that cannot serve a request, as reported in the 503 body. */
export interface UnavailableKey {
  label: string;
  provider: string;
  state: 'disabled' | 'not_entitled' | 'disabled_by_config';
  reason: KeyFailureReason | null;
  lastStatus: number | null;
  disabledAt: string | null;
  retryAfterMs: number | null;
  detail: string | null;
}

export interface NoKeysBody {
  error: string;
  message: string;
  requestId: string;
  retryAfterMs: number | null;
  keys: UnavailableKey[];
  causes: string[];
}

export interface KeyDiagnosis {
  retryAfterMs: number | null;
  keys: UnavailableKey[];
  causes: string[];
}

/**
 * Shared diagnosis for "no key can serve this": which keys are out, why, when
 * one may return. Pure so it can be tested without an app instance.
 */
export function buildKeyDiagnosis(
  keys: UnavailableKey[],
  modelId?: string,
  triedLabels: string[] = [],
): KeyDiagnosis {
  const retryTimes = keys
    .map((k) => k.retryAfterMs)
    .filter((ms): ms is number => typeof ms === 'number' && ms > 0);
  const retryAfterMs = retryTimes.length > 0 ? Math.min(...retryTimes) : null;

  const causes = new Set<string>();
  for (const key of keys) {
    if (key.reason) causes.add(FAILURE_CAUSES[key.reason]);
  }
  if (keys.some((k) => k.state === 'not_entitled')) {
    causes.add('the account has no plan for this provider (403 entitlement)');
  }
  if (keys.some((k) => k.state === 'disabled_by_config')) {
    causes.add('a key is disabled in config (enabled: false) — re-enable it to put it back in rotation');
  }
  const pinned = modelId?.includes('@') ? modelId.slice(modelId.lastIndexOf('@') + 1) : null;
  if (pinned) {
    causes.add(`the request is pinned to @${pinned} and none of its keys are usable`);
  }
  if (triedLabels.length > 0) {
    // No key was selectable, so every key this request touched failed — say
    // which ones. Gating this on an empty keys[] hid the case where an
    // unrelated retired key was listed while the tried keys were not.
    causes.add(
      `keys tried for this request: ${triedLabels.join(', ')} — the upstream kept answering with a retryable error`,
    );
  }

  return { retryAfterMs, keys, causes: [...causes] };
}

/** Build the 503 body sent when no key can be selected at all. */
export function buildNoKeysBody(
  keys: UnavailableKey[],
  requestId: string,
  modelId?: string,
  triedLabels: string[] = [],
): NoKeysBody {
  const diagnosis = buildKeyDiagnosis(keys, modelId, triedLabels);
  const pinned = modelId?.includes('@') ? modelId.slice(modelId.lastIndexOf('@') + 1) : null;
  const retryText =
    diagnosis.retryAfterMs === null ? '' : `; retry in ${Math.ceil(diagnosis.retryAfterMs / 1000)}s`;
  return {
    // Kept for clients that match on the legacy message.
    error: 'All API keys are temporarily unavailable',
    message: pinned
      ? `No usable key for provider ${pinned}${retryText}.`
      : `No usable API key${retryText}.`,
    requestId,
    ...diagnosis,
  };
}

function buildNoKeysResponse(ctx: RetryContext, attempt: number): Response {
  const { state, requestId, kind, modelId } = ctx;
  const triedLabels = [...(state.activeRequests.get(requestId)?.triedKeys ?? [])];
  // A 503 raised between attempts still follows keys that failed: the body
  // names them, so the access entry must too. Null stays reserved for the
  // attempt-0 case, when no key was ever selected.
  const lastTried = triedLabels.at(-1) ?? null;
  const keys = unavailableKeyReports(state);
  const body = buildNoKeysBody(keys, requestId, modelId, triedLabels);

  logger.warn(
    {
      evt: 'request.no_keys',
      requestId,
      attempt,
      kind,
      modelId: modelId ?? null,
      retryAfterMs: body.retryAfterMs,
      unavailable: keys.map((k) => ({ label: k.label, reason: k.reason, status: k.lastStatus })),
    },
    'No API key available for this request',
  );
  completeRequest(state, requestId, false);
  logRequestComplete(ctx, 503, lastTried);
  return new Response(JSON.stringify(body), {
    status: 503,
    headers: { 'content-type': 'application/json' },
  });
}

function buildClientErrorResponse(status: number, errorBody: string, requestId: string): Response {
  // Sanitize upstream error - don't leak internal details
  let safeError: string;
  try {
    const parsed = JSON.parse(errorBody);
    const message = parsed.error?.message || parsed.error || 'Bad Request';
    safeError = JSON.stringify({ error: message, requestId });
  } catch {
    safeError = JSON.stringify({ error: 'Bad Request', requestId });
  }
  return new Response(safeError, {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function handleAllRetriesFailed(ctx: RetryContext, maxRetries: number, lastError: Error | null): Response {
  // Read before completeRequest deletes the context. The last attempt never
  // goes through failoverRequest (the loop ends), so its key is only in
  // currentKey — omitting it hides the key that failed last.
  const active = ctx.state.activeRequests.get(ctx.requestId);
  const lastKeyLabel = active?.currentKey?.label ?? null;
  const triedLabels = [
    ...new Set([...(active?.triedKeys ?? []), ...(active?.currentKey ? [active.currentKey.label] : [])]),
  ];
  completeRequest(ctx.state, ctx.requestId, false);
  logger.error(
    { evt: 'request.retries_exhausted', requestId: ctx.requestId, err: lastError, kind: ctx.kind },
    ctx.kind === 'standard'
      ? 'All %d retries exhausted, returning 502'
      : 'Streaming failed after %d attempts',
    maxRetries,
  );
  logRequestComplete(ctx, 502, lastKeyLabel);
  const message = ctx.kind === 'standard'
    ? 'Upstream service unavailable after multiple attempts'
    : 'Streaming service unavailable after multiple attempts';
  // Status stays 502 (the upstream did answer with errors), but when every key
  // is now out of rotation the body says which and why — otherwise the caller
  // sees "unavailable" and has no way to tell a revoked key from a 429.
  // Scoped to the keys this request tried: an unrelated key retired in config
  // must not be blamed for the failure.
  const unavailable = unavailableKeyReports(ctx.state, triedLabels);
  // Always present: an empty keys[] with a cause is the honest answer when the
  // pool is healthy but every key was tried.
  const diagnosis = buildKeyDiagnosis(unavailable, ctx.modelId, triedLabels);
  return new Response(
    JSON.stringify({
      error: 'Bad Gateway',
      message,
      requestId: ctx.requestId,
      ...diagnosis,
    }),
    { status: 502, headers: { 'content-type': 'application/json' } },
  );
}

// --- Logging helpers (preserve original log message format) ---

/**
 * One line per finished request — the access log. Exactly one per request:
 * success, upstream client error, no usable key (503) and retries exhausted
 * (502) are mutually exclusive paths.
 *
 * The same entry is pushed to the in-memory buffer served by `GET /debug/recent`
 * (when enabled), so the two views cannot drift. `keyLabel` is the key that
 * served the request, or the last key tried when the proxy answers 502 or a 503
 * raised after keys were tried; null only when no key was ever selected.
 */
function logRequestComplete(
  ctx: RetryContext,
  status: number,
  keyLabel: string | null,
): void {
  const entry: RecentRequestEntry = {
    requestId: ctx.requestId,
    at: new Date().toISOString(),
    method: ctx.method,
    path: ctx.path,
    model: ctx.modelId ?? null,
    provider: ctx.lastProvider ?? null,
    keyLabel,
    status,
    durationMs: Date.now() - ctx.startedAt,
    stream: ctx.kind === 'streaming',
    attempt: ctx.attempt + 1,
  };
  logger.info({ evt: 'request.complete', ...entry }, 'request complete');
  ctx.recentRequests?.push(entry);
}

function logKeyAttempt(requestId: string, key: KeySnapshot, attempt: number, kind: RequestKind): void {
  logger.info(
    { requestId, keyLabel: key.label, attempt, kind },
    kind === 'standard'
      ? 'Forwarding request to upstream using key %s'
      : 'Streaming request with key %s',
    maskKey(key.key),
  );
}

/**
 * Record a key failure and log the transition. The line is the `key.state`
 * event: reason + upstream status are what make a flapping key visible without
 * reading the source.
 */
function recordKeyFailure(
  state: ProxyState,
  keyLabel: string,
  errorType: ErrorType,
  requestId: string,
  info?: KeyFailureInfo,
): void {
  markKeyFailed(state, keyLabel, errorType, info);
  const key = state.keys.find((k) => k.label === keyLabel);
  if (!key) return;
  // Below the threshold the key keeps serving — nothing changed, no line.
  if (key.enabled && key.consecutiveFailures < state.circuitBreakerThreshold) return;
  logger.warn(
    {
      evt: 'key.state',
      requestId,
      keyLabel,
      provider: key.provider,
      enabled: key.enabled,
      reason: key.lastError?.reason,
      status: key.lastError?.status,
      consecutiveFailures: key.consecutiveFailures,
      cooldownMs: state.circuitBreakerCooldownMs,
    },
    'Key left rotation',
  );
}

/** Mark a key as succeeded and log when it returns from a disable. */
function recordKeySuccess(state: ProxyState, keyLabel: string, requestId: string): void {
  const before = state.keys.find((k) => k.label === keyLabel);
  if (!before) return;
  const wasOut = !before.enabled || before.disabledAt !== null;
  markKeySucceeded(state, keyLabel);
  if (!wasOut) return;
  logger.info(
    { evt: 'key.state', requestId, keyLabel, provider: before.provider, enabled: true },
    'Key back in rotation',
  );
}

function logUpstreamError(
  requestId: string,
  key: KeySnapshot,
  status: number,
  errorType: string,
  errorBody: string,
  kind: RequestKind,
  durationMs?: number,
): void {
  if (kind === 'standard') {
    logger.warn(
      {
        evt: 'upstream.error',
        requestId,
        keyLabel: key.label,
        status,
        errorType,
        kind,
        durationMs,
        // Redact before truncating: a 401 that echoes the bearer must not write
        // a working key into the access log or daemon.log.
        bodyPrefix: redactSecrets(errorBody).slice(0, 200),
      },
      'Upstream returned error',
    );
  } else {
    logger.warn(
      { evt: 'upstream.error', requestId, keyLabel: key.label, status, kind, durationMs },
      'Upstream streaming error',
    );
  }
}

function logTimeout(requestId: string, key: KeySnapshot, timeoutMs: number, kind: RequestKind): void {
  logger.warn(
    { evt: 'upstream.timeout', requestId, keyLabel: key.label, kind, timeoutMs },
    kind === 'standard'
      ? 'Request timed out, retrying with next key'
      : 'Streaming request timed out, retrying with next key',
  );
}

function logNetworkError(requestId: string, key: KeySnapshot, err: unknown, kind: RequestKind): void {
  logger.error(
    { evt: 'upstream.network_error', requestId, keyLabel: key.label, err, kind },
    kind === 'standard'
      ? 'Network error forwarding to upstream'
      : 'Network error during streaming',
  );
}

// ---------------------------------------------------------------------------
// Success handlers
// ---------------------------------------------------------------------------

const standardSuccessHandler: SuccessHandler = async (response, state, requestId, keyLabel, provider) => {
  logger.info(
    { requestId, keyLabel, status: response.status },
    'Upstream request succeeded',
  );
  const responseBody = await response.text();
  // Non-streaming bodies report the request's token usage at the top level
  // (OpenAI shape); recording it is what makes `saros-proxy usage` show real
  // consumption for providers with no quota API (CommandCode).
  recordKeyTokens(keyLabel, parseJsonBody(responseBody).value?.usage);
  const downstreamHeaders = buildDownstreamHeaders(response.headers);
  downstreamHeaders.set('X-Proxy-Key-Label', keyLabel);
  downstreamHeaders.set('X-Proxy-Request-Id', requestId);
  downstreamHeaders.set('X-Proxy-Provider', provider);
  return new Response(NULL_BODY_STATUSES.has(response.status) ? null : responseBody, {
    status: response.status,
    headers: downstreamHeaders,
  });
};

const streamingSuccessHandler: SuccessHandler = async (response, state, requestId, keyLabel, provider) => {
  const responseHeaders = buildDownstreamHeaders(response.headers);
  responseHeaders.set('X-Proxy-Key-Label', keyLabel);
  responseHeaders.set('X-Proxy-Request-Id', requestId);
  responseHeaders.set('X-Proxy-Provider', provider);

  // A streaming request can still receive a bodyless success (204/205/304):
  // pass the status through instead of inventing an SSE stream or a 502.
  if (NULL_BODY_STATUSES.has(response.status)) {
    return new Response(null, { status: response.status, headers: responseHeaders });
  }

  if (!response.body) {
    logger.error({ requestId, keyLabel }, 'Streaming response missing body');
    return new Response(
      JSON.stringify({ error: 'Bad Gateway', message: 'Upstream response missing body', requestId }),
      { status: 502, headers: { 'content-type': 'application/json' } },
    );
  }
  const wrappedStream = wrapStreamWithErrorDetection(response.body, state, requestId, keyLabel);
  responseHeaders.set('content-type', 'text/event-stream');
  responseHeaders.set('cache-control', 'no-cache');
  responseHeaders.set('connection', 'keep-alive');
  return new Response(wrappedStream, { status: 200, headers: responseHeaders });
};

interface HandleRequestOptions {
  state: ProxyState;
  requestId: string;
  config: ProxyConfig;
  method: string;
  path: string;
  incomingHeaders: Headers;
  bodyText: string;
  /** Model id from the request body — drives provider-affinity routing. */
  modelId?: string;
  maxRetries?: number;
  /** In-memory access buffer; absent when SAROS_DEBUG_BUFFER=0. */
  recentRequests?: RecentRequestBuffer;
}

/**
 * Forward a (non-streaming) request to the upstream with automatic
 * key failover on KeyFault and ServerFault responses.
 */
async function handleWithFailover(opts: HandleRequestOptions): Promise<Response> {
  return executeWithRetry({
    state: opts.state,
    requestId: opts.requestId,
    config: opts.config,
    method: opts.method,
    path: opts.path,
    incomingHeaders: opts.incomingHeaders,
    bodyText: opts.bodyText,
    kind: 'standard',
    modelId: opts.modelId,
    onSuccess: standardSuccessHandler,
    maxRetries: opts.maxRetries ?? MAX_RETRIES,
    recentRequests: opts.recentRequests,
  });
}

/**
 * Handle a streaming request with automatic key failover and mid-stream
 * error detection.  Streams SSE chunks directly to the client and wraps
 * the stream to detect error markers mid-response.
 */
async function handleStreamingRequest(opts: HandleRequestOptions): Promise<Response> {
  return executeWithRetry({
    state: opts.state,
    requestId: opts.requestId,
    config: opts.config,
    method: opts.method,
    path: opts.path,
    incomingHeaders: opts.incomingHeaders,
    bodyText: opts.bodyText,
    kind: 'streaming',
    modelId: opts.modelId,
    onSuccess: streamingSuccessHandler,
    maxRetries: opts.maxRetries ?? MAX_RETRIES,
    recentRequests: opts.recentRequests,
  });
}

/**
 * Pull token counts out of one SSE event, across every streaming surface saros
 * relays: Chat Completions (top-level `usage`), OpenAI Responses
 * (`response.usage` on `response.completed`) and Anthropic Messages
 * (`message.usage` on `message_start`). A reader that only knew the first
 * shape booked zero for the other two. `message` is only consulted on
 * `message_start`: other event types may carry an unrelated business object
 * under that key (e.g. streamed decision payloads).
 */
function extractEventUsage(parsed: Record<string, unknown>): unknown {
  if (parsed.usage) return parsed.usage;
  const containers: unknown[] = [parsed.response];
  if (parsed.type === 'message_start') containers.push(parsed.message);
  for (const container of containers) {
    if (!container || typeof container !== 'object' || Array.isArray(container)) continue;
    const nested = (container as Record<string, unknown>).usage;
    if (nested) return nested;
  }
  return null;
}

/**
 * Merge one event's usage into the stream total. Anthropic splits the counts
 * across events — `message_start` carries the prompt tokens, `message_delta`
 * the cumulative output tokens — so last-one-wins would book zero prompt
 * tokens for every Messages stream. Every documented surface reports
 * cumulative per-field counts, so the largest value seen is the final one;
 * identical repeats (CommandCode sends `usage` twice) are no-ops.
 */
function mergeStreamUsage(target: Record<string, number>, next: unknown): void {
  if (!next || typeof next !== 'object' || Array.isArray(next)) return;
  for (const [field, value] of Object.entries(next as Record<string, unknown>)) {
    if (typeof value !== 'number' || !Number.isFinite(value)) continue;
    target[field] = Math.max(target[field] ?? 0, value);
  }
}

/**
 * Wrap an upstream SSE stream with error detection.
 * Parses SSE events properly to avoid false positives on
 * `"error"` appearing in non-error JSON payloads.
 * If an error marker is detected mid-stream, the failed key is penalised,
 * a proxy_error SSE event is sent to the client, and the stream is closed.
 */
function wrapStreamWithErrorDetection(
  upstreamStream: ReadableStream<Uint8Array>,
  state: ProxyState,
  requestId: string,
  keyLabel: string,
): ReadableStream<Uint8Array> {
  const reader = upstreamStream.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = '';

  // Usage is booked exactly once, when the stream ends. Upstreams may repeat
  // the same counts on more than one chunk (CommandCode sends them on the
  // finish chunk and on the trailing usage-only chunk) and Anthropic splits
  // them across events, so counts are merged per field instead of replaced.
  let streamUsage: Record<string, number> | null = null;
  let usageBooked = false;
  const bookUsage = (): void => {
    if (usageBooked) return;
    usageBooked = true;
    recordKeyTokens(keyLabel, streamUsage);
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();

        if (done) {
          bookUsage();
          controller.close();
          return;
        }

        // Decode chunk and parse SSE events
        const chunk = decoder.decode(value, { stream: true });
        buffer += chunk;

        // SSE events are delimited by \n\n
        const events = buffer.split('\n\n');
        // Keep the last incomplete event (partial data) in the buffer
        buffer = events.pop() || '';

        for (const event of events) {
          const dataLine = event.split('\n').find(line => line.startsWith('data:'));
          if (!dataLine) continue;
          try {
            const parsed = JSON.parse(dataLine.slice(5).trim());
            if (parsed && (parsed.error || parsed.type === 'error')) {
              logger.warn({ requestId, keyLabel }, 'Error detected in stream');
              recordKeyFailure(state, keyLabel, 'ServerFault', requestId, {
                body: JSON.stringify(parsed),
              });
              // Whatever the upstream reported before failing was consumed.
              bookUsage();
              controller.enqueue(
                encoder.encode(
                  'data: {"type":"proxy_error","message":"Upstream stream error"}\n\n',
                ),
              );
              controller.close();
              return;
            }
            // Intermediate chunks send `usage: null`; the counts arrive on the
            // finish chunk and/or a usage-only chunk (see bookUsage), or split
            // across `response.completed` / `message_start` / `message_delta`.
            const eventUsage = extractEventUsage(parsed);
            if (eventUsage) {
              streamUsage ??= {};
              mergeStreamUsage(streamUsage, eventUsage);
            }
          } catch {
            // Invalid JSON in SSE event — not an error we can classify, ignore
          }
        }

        // Pass through the chunk as-is
        controller.enqueue(value);
      } catch (err) {
        logger.error({ requestId, keyLabel, err }, 'Stream read error');
        recordKeyFailure(state, keyLabel, 'ServerFault', requestId, {
          body: err instanceof Error ? err.message : String(err),
        });
        bookUsage();
        controller.enqueue(
          encoder.encode(
            'data: {"type":"proxy_error","message":"Stream interrupted"}\n\n',
          ),
        );
        controller.close();
      }
    },

    cancel() {
      // The client hung up, but the upstream already spent the tokens.
      bookUsage();
      reader.cancel();
    },
  });
}

// ---------------------------------------------------------------------------
// App factory
// ---------------------------------------------------------------------------

export function createProxyApp(config: ProxyConfig): Hono {
  const state: ProxyState = createProxyState(config.keys, {
    circuitBreakerThreshold: config.circuitBreakerThreshold,
    circuitBreakerCooldownMs: config.circuitBreakerCooldownMs,
  });
  // Last proxied requests, in memory only. `SAROS_DEBUG_BUFFER=0` removes the
  // instance entirely: `/debug/recent` answers 404 and nothing is stored.
  const recentRequests = isDebugBufferEnabled() ? createRecentRequestBuffer() : undefined;
  // Model→provider affinity: requests naming a provider-specific model
  // (e.g. commandcode's vendor-prefixed ids) are routed to a matching key
  // first; 'maybe' providers remain as fallback. Bare-name matching lets
  // shared models (deepseek-v4-flash etc.) rotate across ALL serving keys
  // cross-provider. No-op for single-provider pools and when no provider
  // claims the model.
  state.affinityResolver = (providerId, modelId, path) => {
    const provider = getProvider(providerId as ProviderId);
    if (!provider) return 'maybe';
    const endpoint = path === undefined ? undefined : modelEndpointOf(path);
    const direct = provider.modelAffinity(modelId, endpoint);
    if (direct !== 'maybe') return direct;
    // Bare-name cross-check: 'deepseek-v4-flash' may be commandcode's
    // 'deepseek/deepseek-v4-flash'.
    const bare = (modelId.split('/').pop() ?? modelId).toLowerCase();
    return provider.modelAffinityByName?.(bare, endpoint) ?? 'maybe';
  };

  const app = new Hono();

  // --- Rate limiting (prevent DoS and key exhaustion) ---
  app.use('*', rateLimiter({
    windowMs: RATE_LIMIT_WINDOW_MS,
    limit: RATE_LIMIT_MAX,
    standardHeaders: true, // Return rate limit info in headers
    keyGenerator: (c) => {
      const forwarded = c.req.header('x-forwarded-for');
      if (forwarded) return forwarded.split(',')[0].trim();
      const realIp = c.req.header('x-real-ip');
      if (realIp) return realIp;
      // Fall back to socket remote address for direct connections
      // c.get('remote') is set by @hono/node-server via ContextVariableMap augmentation
      return c.get('remote')?.address ?? 'unknown';
    },
    message: { error: 'Too many requests, please try again later' },
  }));

  // --- CORS (configurable origins) ---
  app.use(
    '*',
    cors({
      // Browser JS cannot read a response header unless it is exposed: without
      // this the X-Proxy-* annotations are visible to curl but not to fetch().
      exposeHeaders: ['X-Proxy-Key-Label', 'X-Proxy-Request-Id', 'X-Proxy-Provider'],
      origin: (origin: string) => {
        if (!origin) return null; // Non-browser requests (no Origin header) — skip CORS
        const allowed = config.allowedOrigins.some((pattern) => {
          // Escape regex special chars, then replace \* with .*
          const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
          const regex = new RegExp('^' + escaped.replaceAll(String.raw`\*`, '.*') + '$');
          return regex.test(origin);
        });
        if (allowed) return origin;
        logger.warn('CORS violation: origin "%s" not allowed', origin);
        return null;
      },
    }),
  );

  // --- Health check ---
  app.get('/health', (c: Context) => {
    const keys = state.keys;
    const enabledCount = keys.filter((k) => k.enabled).length;
    const disabledCount = keys.length - enabledCount;
    const activeCount = state.activeRequests.size;

    return c.json({
      status: 'ok',
      // The running package, so `update` can prove the restarted daemon is
      // the version it just installed instead of a lingering old process.
      version: getVersion(),
      uptime: process.uptime(),
      keyCount: keys.length,
      enabledCount,
      disabledCount,
      // Keys whose account has no plan for their provider (403 entitlement):
      // kept out of rotation until the usage refresh clears the flag.
      entitledCount: keys.filter((k) => k.entitled).length,
      activeRequests: activeCount,
      circuitBreakerThreshold: state.circuitBreakerThreshold,
      circuitBreakerCooldownMs: state.circuitBreakerCooldownMs,
      // Per-key state: what is out of rotation, why, and when it may return.
      // Never contains the credential.
      keys: describeKeys(state),
      // Per-provider key counts (multi-provider pools)
      providers: keys.reduce<Record<string, { total: number; enabled: number }>>((acc, k) => {
        const entry = (acc[k.provider] ??= { total: 0, enabled: 0 });
        entry.total++;
        if (k.enabled) entry.enabled++;
        return acc;
      }, {}),
    });
  });

  // --- Recent proxied requests (in-memory, opt-out) ---
  // Same entries as the `request.complete` access lines: requestId, provider,
  // key label and outcome — never credentials, headers or bodies.
  app.get('/debug/recent', (c: Context) => {
    if (!recentRequests) return c.json({ error: 'Not Found' }, 404);
    return c.json(recentRequests.snapshot());
  });

  // --- Models discovery endpoint (OpenAI-compatible) ---
  // Returns the full model list so the OpenCode client can discover all
  // available models. Without this, OpenCode falls back to a hardcoded
  // list of ~3 models (one per series).
  // NOTE: Rate limiting applies to these routes via the '*' middleware above.
  app.get('/v1/models', (_c: Context) => getModelsList(config));
  app.get('/zen/go/v1/models', (_c: Context) => getModelsList(config));

  // --- Upstream proxy handler (reused by both routes) ---
  async function handleProxyRequest(c: Context, path: string): Promise<Response> {
    const requestId = generateRequestId();
    const method = c.req.method;
    const incomingHeaders = c.req.raw.headers;

    // Reject oversized requests early via Content-Length header
    const contentLength = c.req.header('content-length');
    if (contentLength && Number.parseInt(contentLength) > MAX_BODY_SIZE) {
      return c.json({ error: 'Request body too large', requestId }, 413);
    }

    // Read the body text once (needed for streaming detection and forwarding)
    const bodyText = method === 'GET' || method === 'HEAD' ? '' : await c.req.text();

    // Reject requests whose actual body exceeds the limit
    if (bodyText.length > MAX_BODY_SIZE) {
      return c.json({ error: 'Request body too large', requestId }, 413);
    }

    // One parse serves the malformed-JSON guard, streaming detection and
    // model tracking.
    const parsedBodyResult = parseJsonBody(bodyText);

    // A body declared as JSON but not parseable cannot be forwarded: it would
    // reach the upstream as-is and come back as a provider-specific 400. Other
    // content types (multipart audio uploads, octet-stream) are deliberately
    // forwarded untouched. Rejecting here happens before any key is selected
    // or usage probe runs.
    const contentType = c.req.header('content-type') ?? '';
    if (/^application\/(?:[\w.+-]+\+)?json\b/i.test(contentType) && parsedBodyResult.malformed) {
      logger.warn(
        { evt: 'request.invalid_json', requestId, method, path, bodyLength: bodyText.length },
        'Rejected request with malformed JSON body',
      );
      return c.json({ error: 'Invalid JSON body', requestId }, 400);
    }

    maybeRefreshUsage(state, config);

    const parsedBody = parsedBodyResult.value;

    // Track most-used models for `saros-proxy usage` (best-effort)
    if (parsedBody) {
      const model = parsedBody.model;
      if (typeof model === 'string' && model.length > 0) recordModelRequest(model);
    }

    // Check for streaming mode
    if (parsedBody?.stream === true) {
      logger.info({ requestId, method, path }, 'Streaming request detected');
      return handleStreamingRequest({
        state,
        requestId,
        config,
        method,
        path,
        incomingHeaders,
        bodyText,
        modelId: typeof parsedBody.model === 'string' ? parsedBody.model : undefined,
        recentRequests,
      });
    }

    // Non-streaming request with failover
    return handleWithFailover({
      state,
      requestId,
      config,
      method,
      path,
      incomingHeaders,
      bodyText,
      modelId: typeof parsedBody?.model === 'string' ? parsedBody.model : undefined,
      recentRequests,
    });
  }

  // Unified catch-all: rewrites /v1/* → /zen/go/v1/* for upstream forwarding
  app.all('/zen/go/v1/*', (c: Context) => handleProxyRequest(c, c.req.path));
  // OpenAI-compatible proxy path — lets standard API clients (e.g. Odysseus,
  // Cursor, LibreChat) use the proxy without the /zen/go/ prefix.
  // The path is rewritten to the upstream's native prefix so the upstream
  // receives /zen/go/v1/... and returns a valid response.
  app.all('/v1/*', (c: Context) => handleProxyRequest(c, c.req.path.replace('/v1/', '/zen/go/v1/')));

  return app;
}
