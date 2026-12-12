/**
 * proxy-logic.ts — Pure production logic. Saros picks the best key per request.
 *
 * No I/O, no console.log, no HTTP — completely portable and testable.
 *
 * Critical fixes over prototype:
 *   C1. Circuit breaker cooldown (lazy auto-re-enable via disabledAt)
 *   C2. Error classification (KeyFault | RequestFault | ServerFault)
 *   C3. Read-only KeySnapshot returned instead of mutable ApiKey reference
 *   C4. Request-scoped key tracking (activeRequests map)
 */

import { DEFAULT_CIRCUIT_BREAKER_COOLDOWN_MS } from './constants.js';
import { redactSecrets } from './log-redact.js';

// ---------------------------------------------------------------------------
// Interfaces & Types
// ---------------------------------------------------------------------------

interface ApiKey {
  label: string;
  key: string;
  /** Provider id ('opencode-go' | 'commandcode' | future extensions). */
  provider: string;
  enabled: boolean;
  consecutiveFailures: number;
  lastUsed: number | null;
  disabledAt: number | null; // C1: timestamp when key was disabled for cooldown
  /** Monthly used percent (0-100) reported by the upstream usage API. */
  usagePercent: number | null;
  /**
   * Consumption as a percentage of the monthly budget, derived from the
   * tightest quota window (5h = 20%, weekly = 50%, monthly = 100% of the
   * month). Drives the rotation weight; null until a usage snapshot supplies
   * a monthly anchor. A partial snapshot can only raise an already anchored
   * value, never lower it, and never anchors a key by itself.
   */
  effectivePercent: number | null;
  /**
   * True when any quota window (5h, weekly or monthly) is at 100%. Weight 0
   * in rotation: a month with room does not help when the upstream already
   * rejects the key for a spent shorter window.
   */
  exhausted: boolean;
  /**
   * False when the upstream rejected this key for lack of plan
   * (403 EntitlementError / upgrade_required): the account cannot use the
   * provider's models at all, so the key leaves rotation until the usage
   * refresh sees it work again. Independent of the circuit breaker — this is
   * not a transient fault.
   */
  entitled: boolean;
  /** Smooth weighted round-robin state (nginx-style). */
  currentWeight: number;
  /** Why the key last left rotation — reported by /health and the 503 body. */
  lastError: KeyFailure | null;
  /**
   * True when the key was retired in config (`enabled: false`). Separate from
   * `enabled` so a success (or a cooldown) can never put it back in rotation.
   */
  disabledByConfig: boolean;
  /** True when the credential arrived as an `enc:` envelope in config. */
  encrypted: boolean;
}

/** Why a key is out of rotation, derived from the upstream verdict. */
export type KeyFailureReason = 'auth' | 'quota' | 'rate_limit' | 'server';

export interface KeyFailure {
  /** Upstream HTTP status, when the failure came from a response. */
  status: number | null;
  reason: KeyFailureReason;
  /** Epoch ms. */
  at: number;
  /** Short upstream message (≤200 chars). Never contains the credential. */
  detail: string | null;
}

/** Upstream context for a failure, passed by the caller that saw it. */
export interface KeyFailureInfo {
  status?: number;
  body?: string;
}

/** Public projection of one key's state — never contains the credential. */
export interface KeyHealthReport {
  label: string;
  provider: string;
  enabled: boolean;
  entitled: boolean;
  /** True when the key was retired in config (`enabled: false`). */
  disabledByConfig: boolean;
  /** True when the credential is stored as an `enc:` envelope, never its value. */
  encrypted: boolean;
  consecutiveFailures: number;
  disabledAt: string | null;
  retryAfterMs: number | null;
  lastError: { status: number | null; reason: KeyFailureReason; at: string } | null;
  /** Monthly used percent (0-100) of this key's provider budget. */
  usagePercent: number | null;
}

/** Fields needed to answer "can this key be used right now?". */
export interface KeyAvailability {
  enabled: boolean;
  consecutiveFailures: number;
  disabledAt: number | null;
}

/** Read-only projection returned to callers — cannot mutate internal state. */
export interface KeySnapshot {
  label: string;
  key: string;
  /** Provider this key belongs to (set at state creation from config). */
  provider: string;
}

/** Tracks a single HTTP request's key usage through its lifecycle. */
interface RequestContext {
  requestId: string;
  triedKeys: string[]; // keys already attempted for this request (for failover)
  currentKey: KeySnapshot | null; // the key currently in use by this request
  /**
   * Provider filter fixed at selection time (model affinity / @suffix pin).
   * Failover re-applies it so a pinned commandcode request never fails over
   * to an opencode-go key that cannot serve the (already rewritten) model id.
   */
  providerFilter?: (provider: string) => boolean;
  /** True when the model is provider-pinned (@suffix) — tier-3 cross-provider fallback disabled. */
  pinned?: boolean;
  /** Providers that rejected the model for this request; failover never returns to them. */
  rejectedProviders?: Set<string>;
}

export interface ProxyState {
  keys: ApiKey[];
  currentIndex: number;
  circuitBreakerThreshold: number;
  circuitBreakerCooldownMs: number;
  activeRequests: Map<string, RequestContext>; // C4
  /**
   * Optional model→provider affinity resolver: (providerId, modelId, path) →
   * 'yes' | 'no' | 'maybe'. Wired from the provider registry at app setup;
   * absence disables affinity routing (single-provider behavior).
   */
  affinityResolver?: (provider: string, modelId: string, path?: string) => 'yes' | 'no' | 'maybe';
}

/**
 * Error classification for HTTP responses.
 * - KeyFault: the API key should be penalised (invalid, revoked, quota exhausted)
 * - RequestFault: the request itself is bad — no key penalisation
 * - ServerFault: transient server issue — key penalised (normal circuit-breaker)
 * - NetworkFault: timeout / connection error — no key penalisation. The
 *   upstream base URL is shared by every key, so network-level failures are
 *   not a per-key fault; disabling keys for them caused total-blackout
 *   lockups ("all keys unavailable") when the upstream hung. Failover still
 *   tries the next key for this request.
 */
export type ErrorType = 'KeyFault' | 'RequestFault' | 'ServerFault' | 'NetworkFault';

// ---------------------------------------------------------------------------
// State Factory
// ---------------------------------------------------------------------------

export function createProxyState(
  keys: Array<{
    label: string;
    key: string;
    provider?: string;
    enabled?: boolean;
    encrypted?: boolean;
  }>,
  options?: {
    circuitBreakerThreshold?: number;
    circuitBreakerCooldownMs?: number;
  },
): ProxyState {
  return {
    keys: keys.map((k) => ({
      label: k.label,
      key: k.key,
      provider: k.provider ?? 'opencode-go',
      enabled: k.enabled ?? true,
      consecutiveFailures: 0,
      lastUsed: null,
      disabledAt: null,
      usagePercent: null,
      effectivePercent: null,
      exhausted: false,
      entitled: true,
      currentWeight: 0,
      lastError: null,
      disabledByConfig: k.enabled === false,
      encrypted: k.encrypted === true,
    })),
    currentIndex: 0,
    circuitBreakerThreshold: options?.circuitBreakerThreshold ?? 3,
    circuitBreakerCooldownMs: options?.circuitBreakerCooldownMs ?? DEFAULT_CIRCUIT_BREAKER_COOLDOWN_MS,
    activeRequests: new Map(),
  };
}

// ---------------------------------------------------------------------------
// Internal Helpers
// ---------------------------------------------------------------------------

/**
 * Internal: return a read-only snapshot of the key already selected.
 * (Keeps mutation paths through markKeyFailed / markKeySucceeded.)
 */
function toSnapshot(key: ApiKey): KeySnapshot {
  return { label: key.label, key: key.key, provider: key.provider };
}

/**
 * Internal: check whether a key is available (enabled & under threshold).
 * If the key is disabled but past its cooldown window, it is lazily re-enabled
 * (C1 — fixes dead-code cooldown).
 */
function isKeyAvailable(state: ProxyState, key: ApiKey): boolean {
  // Retired in config: never re-enabled by a cooldown, a success or a restart
  // without a config change.
  if (key.disabledByConfig) return false;
  // Entitlement is definitive, not transient: a key whose account has no
  // plan for this provider must not be retried until the usage refresh
  // clears the flag.
  if (!key.entitled) return false;

  if (key.enabled && key.consecutiveFailures < state.circuitBreakerThreshold) {
    return true;
  }

  // C1: lazy auto-re-enable after cooldown expires
  if (!key.enabled && key.disabledAt !== null) {
    const elapsed = Date.now() - key.disabledAt;
    if (elapsed >= state.circuitBreakerCooldownMs) {
      key.enabled = true;
      key.consecutiveFailures = 0;
      key.disabledAt = null;
      return true;
    }
  }

  return false;
}

/**
 * Internal: return the set of key labels that are currently *in use* by
 * active requests (C4 double-booking avoidance).
 *
 * Previously this collected ALL ctx.triedKeys, which meant an abandoned key
 * (one a request failed over from) stayed globally excluded even though
 * nobody was using it.  Now it only tracks the key each request is actively
 * using (ctx.currentKey).  Tried keys are still excluded per-request via
 * the per-request excludeLabels in selectKeyForRequest/failoverRequest.
 */
function buildBookedLabels(state: ProxyState): Set<string> {
  const booked = new Set<string>();
  for (const [, ctx] of state.activeRequests) {
    if (ctx.currentKey) {
      booked.add(ctx.currentKey.label);
    }
  }
  return booked;
}

/**
 * Internal: find the next available key, skipping:
 *  - disabled / under-cooldown keys
 *  - labels in `excludeLabels`
 *
 * Selection strategy (smooth weighted round-robin, nginx-style):
 *  - When usage data is known for the candidates, keys with more remaining
 *    **monthly** budget are proportionally preferred, measured by the
 *    tightest quota window (`effectivePercent`): monthly 30% used and weekly
 *    10% used still weighs as 30% used. E.g. key X at 30% of its monthly
 *    allowance and key Y at 70% receive ~70%/30% of requests — exact
 *    proportions over a cycle, not random sampling.
 *  - A key with any exhausted window weighs 0, so it is not selected while
 *    another candidate still has room.
 *  - Keys without usage data take the median of the other candidates'
 *    non-exhausted weights (not plain round-robin). Round-robin only applies
 *    when no candidate has usage data at all; with `allowExhausted` (Tier 2+)
 *    it is also the last resort when every candidate is exhausted.
 */
function findNextKey(
  state: ProxyState,
  excludeLabels: Set<string>,
  providerFilter?: (provider: string) => boolean,
  allowExhausted = true,
): KeySnapshot | null {
  const n = state.keys.length;
  if (n === 0) return null;

  const candidates: ApiKey[] = [];
  for (let i = 0; i < n; i++) {
    const key = state.keys[(state.currentIndex + i) % n];
    if (excludeLabels.has(key.label)) continue;
    if (providerFilter && !providerFilter(key.provider)) continue;
    if (!isKeyAvailable(state, key)) continue;
    candidates.push(key);
  }
  if (candidates.length === 0) return null;

  const picked = pickWeighted(state, candidates, allowExhausted);
  if (!picked) return null;
  state.currentIndex = (state.keys.indexOf(picked) + 1) % n;
  picked.lastUsed = Date.now();
  return toSnapshot(picked);
}

/**
 * Rotation weight of one key: 0 when any quota window is spent (the upstream
 * would reject it) even if no usage snapshot anchored the key, otherwise the
 * room left on the tightest window, on the monthly scale. Null only for a key
 * with no usage data and no spent window — `pickWeighted` then gives it the
 * median of the known weights.
 */
export function rotationWeight(key: {
  effectivePercent: number | null;
  exhausted: boolean;
}): number | null {
  if (key.exhausted) return 0;
  if (key.effectivePercent === null) return null;
  return Math.max(0, 100 - key.effectivePercent);
}

/**
 * Internal: smooth weighted round-robin over the candidates.
 *
 * Weight is the remaining **monthly** budget after scaling the tightest quota
 * window to the monthly scale (`100 - effectivePercent`), except that a key
 * with any exhausted window weighs 0 — the upstream would reject it even
 * while the month still has room. A key at monthly 10% but weekly 99% weighs
 * 50.5, not 90: the weekly window is nearly spent, so the month's apparent
 * room is not real.
 *
 * Keys without usage data get the median of the *non-exhausted* known weights.
 * Including the zeros of exhausted keys here would silently drag the neutral
 * weight to 0 (and starve the unknown keys); when no known key has room they
 * get a positive weight instead, so an exhausted key is never preferred.
 * Keys with weight 0 are skipped and their residual `currentWeight` cleared,
 * so a key that just became exhausted cannot win on leftover momentum.
 *
 * Falls back to the first candidate (round-robin order) when no candidate has
 * usage data at all, or — only when `allowExhausted` — when every candidate is
 * out of capacity. Tier 1 passes `false`, so a zero-weight pool yields null
 * and the next tier can share a healthy key instead of serving an exhausted
 * one.
 */
function pickWeighted(
  state: ProxyState,
  candidates: ApiKey[],
  allowExhausted: boolean,
): ApiKey | null {
  const known = candidates.map(rotationWeight);
  if (known.every((w) => w === null)) return candidates[0];

  const roomWeights = candidates
    .map((k, i) => (known[i] !== null && !k.exhausted ? known[i] : null))
    .filter((w): w is number => w !== null && w > 0)
    .sort((a, b) => a - b);
  // No known key has room: unknown keys must still be tried, so give them a
  // full weight instead of the zero median.
  const neutralWeight = roomWeights.length > 0
    ? roomWeights[Math.floor(roomWeights.length / 2)]!
    : 100;
  const finalWeights = known.map((w) => w ?? neutralWeight);
  const totalWeight = finalWeights.reduce((sum, w) => sum + w, 0);
  if (totalWeight === 0) {
    // Nothing has room: keep the round-robin fallback momentum-free so a key
    // that frees up later does not start with stale weight.
    for (const key of candidates) key.currentWeight = 0;
    return allowExhausted ? candidates[0] : null;
  }

  let best: ApiKey | null = null;
  let bestWeight = -Infinity;
  for (let i = 0; i < candidates.length; i++) {
    if (finalWeights[i] === 0) {
      candidates[i].currentWeight = 0;
      continue;
    }
    candidates[i].currentWeight += finalWeights[i];
    if (candidates[i].currentWeight > bestWeight) {
      bestWeight = candidates[i].currentWeight;
      best = candidates[i];
    }
  }
  if (best === null) return candidates[0];
  best.currentWeight -= totalWeight;
  return best;
}

/** Usage snapshot applied to one key. */
export interface KeyUsageMetrics {
  /**
   * Monthly used percent, 0-100, of the key's own provider budget; null when
   * the payload had no derivable monthly value and the previous one must stay.
   */
  usedPercent: number | null;
  /**
   * Consumption as a percentage of the monthly budget from the tightest quota
   * window (`effectiveMonthlyPercent` in `usage-client.ts`). Derived from the
   * windows present in the payload (monthly counts as 0 when absent). A null
   * means no window was usable and the previous value must stay. For a partial
   * payload (`usedPercent === null`) `updateKeyUsage` only applies it to an
   * already anchored key (max with the previous value); an unanchored key
   * stays null and keeps the median/round-robin fallback.
   */
  effectivePercent: number | null;
  /** True when any quota window is at 100%. */
  exhausted: boolean;
}

/**
 * Update per-key usage data. `usedPercent` is the **monthly** percentage of
 * the key's **own provider budget**, not absolute capacity: a mixed pool
 * feeds every provider's number into `pickWeighted`, where only this
 * normalized percent is comparable (opencode-go publishes percentages alone —
 * no counts or caps). `effectivePercent` is the value rotation actually
 * weighs: the same monthly scale after converting the tightest window
 * (5h/wk/monthly), so a key near its weekly cap loses weight before the
 * upstream starts answering 429. `exhausted` means a shorter window already
 * hit its cap, so the key weighs 0 even when the month has room. A null
 * metric means the payload had no derivable value and the previous one is
 * kept. A partial payload (null `usedPercent`) can only raise
 * `effectivePercent` on a key that already has a monthly anchor; it never
 * anchors a key by itself. Keys absent from the map keep their previous
 * values.
 */
export function updateKeyUsage(state: ProxyState, usage: Map<string, KeyUsageMetrics>): void {
  for (const key of state.keys) {
    const metrics = usage.get(key.label);
    if (!metrics) continue;
    // A null metric is "no data", not 0%: keep the last known value so an
    // underivable payload can never turn into maximum weight.
    if (metrics.usedPercent !== null) key.usagePercent = metrics.usedPercent;
    if (metrics.effectivePercent !== null) {
      if (metrics.usedPercent !== null) {
        key.effectivePercent = metrics.effectivePercent;
      } else if (key.effectivePercent !== null) {
        // A partial payload only knows a lower bound for an already anchored
        // key: never let it lower the previous value, or the key would gain
        // slack exactly when a shorter window tightened. It must not anchor a
        // key by itself: with no monthly metric, a present window at 0% would
        // otherwise become maximum weight.
        key.effectivePercent = Math.max(key.effectivePercent, metrics.effectivePercent);
      }
    }
    key.exhausted = metrics.exhausted;
  }
}

/**
 * Mark a key as (not) entitled to use its provider. Unentitled keys are
 * skipped by selection without touching the circuit breaker; the usage
 * refresh flips the flag back as soon as the account can serve requests
 * again.
 */
export function setKeyEntitlement(state: ProxyState, keyLabel: string, entitled: boolean): void {
  const key = state.keys.find((k) => k.label === keyLabel);
  if (key) key.entitled = entitled;
}

// ---------------------------------------------------------------------------
// Request-Scoped Key Tracking (C4)
// ---------------------------------------------------------------------------

/**
 * Split a model id into its model and its optional `@provider` pin.
 * `'a@b@c'` → `{ model: 'a@b', provider: 'c' }`; no pin → `provider: null`.
 */
function splitModelSuffix(modelId: string): { model: string; provider: string | null } {
  const at = modelId.lastIndexOf('@');
  if (at <= 0 || at === modelId.length - 1) return { model: modelId, provider: null };
  return { model: modelId.slice(0, at), provider: modelId.slice(at + 1) };
}

/** Parse a trailing '@provider' suffix from a model id ('x@cc' → 'cc'). */
function parseModelSuffix(modelId: string | undefined): string | null {
  if (!modelId) return null;
  return splitModelSuffix(modelId).provider;
}

/**
 * Resolve the provider-preference predicate for a request.
 *
 * Rule: exclude providers whose verdict is definitively 'no' for the model
 * on the requested path (e.g. claude-* chat on commandcode). Everything else — 'yes' AND 'maybe' —
 * serves the request, so genuinely shared models rotate across ALL their
 * keys regardless of which catalog loaded first. When no provider says 'no'
 * the filter is undefined (legacy any-key behavior).
 */
function makeProviderFilter(
  state: ProxyState,
  modelId?: string,
  path?: string,
): ((provider: string) => boolean) | undefined {
  if (!modelId) return undefined;
  const { model, provider: pinned } = splitModelSuffix(modelId);
  // A pin is an explicit user instruction, and providerForKey always routes the
  // request to the pinned upstream. Selection must therefore stay inside that
  // provider: the old code handed the raw id (`deepseek@commandcode`) to the
  // catalogs, every provider answered 'no', the whole pool got excluded and
  // every pinned request returned 503. Whether the provider can serve the model
  // is the upstream's call — its error beats a generic 503.
  if (pinned) return (provider) => provider === pinned;
  const resolver = state.affinityResolver;
  if (!resolver) return undefined;
  const excluded = new Set<string>();
  for (const key of state.keys) {
    if (excluded.has(key.provider)) continue;
    if (resolver(key.provider, model, path) === 'no') {
      excluded.add(key.provider);
    }
  }
  if (excluded.size === 0) return undefined;
  return (provider) => !excluded.has(provider);
}

/**
 * Obtain a key for a new (or in-flight) request.
 * Creates a RequestContext if one does not already exist for this requestId.
 * Skips keys that have already been tried for this request AND keys booked
 * by any other active request.
 *
 * When a modelId is supplied and some providers claim it (modelAffinity
 * 'yes'), keys of other providers are only used after the preferred pool is
 * exhausted (including its booked-share tier).
 */
export function selectKeyForRequest(
  state: ProxyState,
  requestId: string,
  modelId?: string,
  path?: string,
): KeySnapshot | null {
  // If context already exists, return the already-assigned current key
  const existing = state.activeRequests.get(requestId);
  if (existing) {
    return existing.currentKey;
  }

  // Create new context and pick a fresh key
  const ctx: RequestContext = { requestId, triedKeys: [], currentKey: null };
  state.activeRequests.set(requestId, ctx);

  const providerFilter = makeProviderFilter(state, modelId, path);
  ctx.providerFilter = providerFilter;
  ctx.pinned = Boolean(parseModelSuffix(modelId));

  // Tiers 1–2: an unbooked healthy key (spread load), else share a booked
  // one — better than a 503 when concurrent requests outnumber the pool.
  let snapshot = findUntriedKey(state, ctx, providerFilter);

  // Tier 3: preferred providers exhausted → fall back to any provider
  // (pinned requests exempt: a @provider suffix or messages-only model
  // cannot be served by other providers at all).
  if (!snapshot && providerFilter && !ctx.pinned) {
    snapshot = findNextKey(state, new Set(ctx.triedKeys));
  }

  ctx.currentKey = snapshot;
  return snapshot;
}

/**
 * Failover: record the current key of this request as failed and pick the next
 * available key.  The caller should also call markKeyFailed() with the
 * appropriate ErrorType; this function only manages the request-context
 * tracking (adds the current key to triedKeys).
 */
export function failoverRequest(
  state: ProxyState,
  requestId: string,
): KeySnapshot | null {
  const ctx = state.activeRequests.get(requestId);
  if (!ctx) return null;

  // Record current key as tried
  if (ctx.currentKey) {
    ctx.triedKeys.push(ctx.currentKey.label);
  }

  // The provider preference was fixed when the request context was created;
  // failover re-applies it so cross-provider failover can't pick a key that
  // cannot serve the (possibly rewritten) model id.
  const notRejected = rejectedProviderFilter(ctx);
  const filter = andFilters(ctx.providerFilter, notRejected);

  let snapshot = findUntriedKey(state, ctx, filter);

  // Tier 3: exhausted → any provider, unless the model is provider-pinned.
  // A provider that rejected the model stays excluded.
  if (!snapshot && !ctx.pinned) {
    snapshot = findNextKey(state, new Set(ctx.triedKeys), notRejected);
  }

  ctx.currentKey = snapshot;
  return snapshot;
}

/**
 * Tier 1 (a healthy key no other active request has booked), then tier 2
 * (share a booked key; may fall back to an exhausted one). Keys this request
 * already tried are always skipped.
 */
function findUntriedKey(
  state: ProxyState,
  ctx: RequestContext,
  filter?: (provider: string) => boolean,
): KeySnapshot | null {
  const excludeLabels = new Set([...ctx.triedKeys, ...buildBookedLabels(state)]);
  return findNextKey(state, excludeLabels, filter, false)
    ?? findNextKey(state, new Set(ctx.triedKeys), filter);
}

function rejectedProviderFilter(ctx: RequestContext): ((provider: string) => boolean) | undefined {
  const rejected = ctx.rejectedProviders;
  return rejected ? (provider) => !rejected.has(provider) : undefined;
}

function andFilters(
  a?: (provider: string) => boolean,
  b?: (provider: string) => boolean,
): ((provider: string) => boolean) | undefined {
  if (!a || !b) return a ?? b;
  return (provider) => a(provider) && b(provider);
}

/** What an upstream model rejection rules out for the rest of the request. */
export type ModelRejectionScope = 'key' | 'provider';

/**
 * Failover after the current key was refused the model (see
 * modelRejectionScope). 'provider' excludes every key of that provider for
 * the rest of the request (pinned requests cannot leave it, so they get
 * null); 'key' only skips this key. Providers the catalog accepts are tried
 * first; the ones it ruled out remain as fallback, since the upstream just
 * contradicted the catalog. Returns null — leaving the context untouched —
 * when nothing else can serve, so the caller hands the upstream's own error
 * to the client.
 */
export function failoverAfterModelRejection(
  state: ProxyState,
  requestId: string,
  scope: ModelRejectionScope,
): KeySnapshot | null {
  const ctx = state.activeRequests.get(requestId);
  if (!ctx?.currentKey || (ctx.pinned && scope === 'provider')) return null;

  const current = ctx.currentKey;
  const rejected = new Set(ctx.rejectedProviders ?? []);
  if (scope === 'provider') rejected.add(current.provider);
  const probe: RequestContext = { ...ctx, triedKeys: [...ctx.triedKeys, current.label] };
  const notRejected = rejected.size > 0 ? (provider: string) => !rejected.has(provider) : undefined;
  const snapshot = findUntriedKey(state, probe, andFilters(ctx.providerFilter, notRejected))
    ?? (ctx.pinned ? null : findUntriedKey(state, probe, notRejected));
  if (!snapshot) return null;

  ctx.triedKeys = probe.triedKeys;
  ctx.rejectedProviders = rejected;
  ctx.currentKey = snapshot;
  return snapshot;
}

/**
 * Complete a request: if successful, mark the current key as succeeded;
 * always clean up the request context.
 */
export function completeRequest(
  state: ProxyState,
  requestId: string,
  success: boolean,
): void {
  const ctx = state.activeRequests.get(requestId);
  if (!ctx) return;

  if (success && ctx.currentKey) {
    markKeySucceeded(state, ctx.currentKey.label);
  }

  state.activeRequests.delete(requestId);
}

// ---------------------------------------------------------------------------
// Key Status Mutations
// ---------------------------------------------------------------------------

/**
 * Map an upstream verdict onto the reason shown by /health and the 503 body.
 * classifyHttpError already narrowed the class: KeyFault is a 401 or a 5xx
 * carrying a quota/balance hint, ServerFault is 429 or any other 5xx.
 */
function deriveKeyFailureReason(
  errorType: ErrorType,
  status?: number,
  body?: string,
): KeyFailureReason {
  if (status === 401) return 'auth';
  if (status === 429) return 'rate_limit';
  // classifyHttpError treats any 5xx mentioning "limit" as KeyFault, so a
  // rate-limited 5xx would otherwise be reported as a quota wall.
  if (body && /rate.?limit/i.test(body)) return 'rate_limit';
  if (errorType === 'KeyFault') return 'quota';
  return 'server';
}

/**
 * Human message from an upstream error body for the 503/502 diagnosis.
 * Only the provider's error message is relayed: arbitrary extra fields in the
 * payload (account data, request echoes) must not reach another client.
 */
function upstreamErrorDetail(body: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    // Plain-text upstream errors already are the human message; redact them.
    return redactSecrets(body.slice(0, 200));
  }
  if (typeof parsed === 'string') {
    const text = parsed.trim();
    return text ? redactSecrets(text.slice(0, 200)) : 'upstream error';
  }

  const record = (parsed ?? {}) as Record<string, unknown>;
  const error = record.error;
  const candidates = [
    typeof error === 'string' ? error : undefined,
    (error as { message?: unknown } | undefined)?.message,
    record.message,
  ];
  const message = candidates.find(
    (value): value is string => typeof value === 'string' && value.trim().length > 0,
  );
  return message ? redactSecrets(message.trim().slice(0, 200)) : 'upstream error';
}

/**
 * Mark a key as failed according to the error type (C2) and record why.
 * - KeyFault / ServerFault: penalise the key (KeyFault disables immediately)
 * - RequestFault / NetworkFault: no penalisation (bad request, or network
 *   trouble that is not the key's fault)
 */
export function markKeyFailed(
  state: ProxyState,
  keyLabel: string,
  errorType: ErrorType,
  info?: KeyFailureInfo,
): void {
  if (errorType === 'RequestFault' || errorType === 'NetworkFault') return;

  const key = state.keys.find((k) => k.label === keyLabel);
  if (!key) return;

  // Recorded even when the key stays in rotation (ServerFault below the
  // threshold): this is what explains the state after a later disable.
  key.lastError = {
    status: info?.status ?? null,
    reason: deriveKeyFailureReason(errorType, info?.status, info?.body),
    at: Date.now(),
    // Only the provider's message travels in the 503/502 diagnosis. A body
    // that echoes the submitted bearer must not leak a working key either.
    detail: info?.body ? upstreamErrorDetail(info.body) : null,
  };

  if (errorType === 'KeyFault') {
    // Disable immediately — the key is compromised / rate-limited
    key.consecutiveFailures = state.circuitBreakerThreshold;
    key.enabled = false;
    key.disabledAt = Date.now(); // C1: start cooldown timer
  } else {
    // ServerFault: normal circuit-breaker increment
    key.consecutiveFailures++;
    if (key.consecutiveFailures >= state.circuitBreakerThreshold) {
      key.enabled = false;
      key.disabledAt = Date.now(); // C1: start cooldown timer
    }
  }
}

/**
 * Mark a key as succeeded — resets consecutive failures and clears any
 * cooldown. `enabled` must come back too: a success can arrive after the key
 * was disabled (tier 2 shares a key between concurrent requests, and a stream
 * that fails after completeRequest(…, true) marks failure late). Leaving
 * `enabled=false` with `disabledAt=null` made the key unselectable forever,
 * because isKeyAvailable only revives keys that still carry a disabledAt.
 */
export function markKeySucceeded(state: ProxyState, keyLabel: string): void {
  const key = state.keys.find((k) => k.label === keyLabel);
  if (!key) return;
  // A key retired in config stays out; only the config brings it back.
  if (key.disabledByConfig) return;
  key.enabled = true;
  key.consecutiveFailures = 0;
  // C1: clear cooldown on success so next selection isn't penalised
  key.disabledAt = null;
}

// ---------------------------------------------------------------------------
// Status Queries
// ---------------------------------------------------------------------------

/**
 * Milliseconds until the key becomes selectable again, or null when nothing
 * will bring it back (healthy, retired in config, or no cooldown recorded).
 * A key past its cooldown but not yet lazily revived reports 0 — it is
 * selectable on the next request, which is not "already selectable" here.
 * Pure: unlike isKeyAvailable this never revives the key.
 */
export function keyRetryAfterMs(
  state: Pick<ProxyState, 'circuitBreakerThreshold' | 'circuitBreakerCooldownMs'>,
  key: KeyAvailability,
  now = Date.now(),
): number | null {
  const usable = key.enabled && key.consecutiveFailures < state.circuitBreakerThreshold;
  if (usable) return null;
  if (!key.enabled && key.disabledAt !== null) {
    return Math.max(0, key.disabledAt + state.circuitBreakerCooldownMs - now);
  }
  return null;
}

/**
 * Per-key state for /health. Labels are already public (X-Proxy-Key-Label);
 * the credential and the upstream message are not part of this projection.
 */
export function describeKeys(state: ProxyState, now = Date.now()): KeyHealthReport[] {
  return state.keys.map((key) => ({
    label: key.label,
    provider: key.provider,
    enabled: key.enabled,
    entitled: key.entitled,
    disabledByConfig: key.disabledByConfig,
    encrypted: key.encrypted,
    consecutiveFailures: key.consecutiveFailures,
    disabledAt: key.disabledAt === null ? null : new Date(key.disabledAt).toISOString(),
    retryAfterMs: keyRetryAfterMs(state, key, now),
    lastError: key.lastError
      ? {
          status: key.lastError.status,
          reason: key.lastError.reason,
          at: new Date(key.lastError.at).toISOString(),
        }
      : null,
    usagePercent: key.usagePercent,
  }));
}

// ---------------------------------------------------------------------------
// Error Classification (C2)
// ---------------------------------------------------------------------------

/** Upstream wording for "this provider does not serve that model". */
const MODEL_NOT_SERVED = /\bmodel\s+[\\"'`]*[^\s\\"'`,:]+[\\"'`]*\s+is not supported|unsupported_model|ModelError/i;
/** The 4xx statuses classifyHttpError can report as a RequestFault. */
const MODEL_REJECTION_STATUSES = new Set([400, 401, 403, 404, 422]);
/** Plan gating: the key's plan lacks the model; other keys may have it. */
const MODEL_NOT_IN_PLAN = /MODEL_NOT_IN_PLAN/i;

/**
 * Scope of a 4xx that refuses the model itself rather than the request shape:
 * 'provider' when the provider does not serve the model, 'key' when only this
 * key's plan lacks it, null for every other error (those would fail the same
 * way on every key, so they are not retried).
 */
export function modelRejectionScope(status: number, body: string): ModelRejectionScope | null {
  if (!MODEL_REJECTION_STATUSES.has(status)) return null;
  if (MODEL_NOT_IN_PLAN.test(body)) return 'key';
  return MODEL_NOT_SERVED.test(body) ? 'provider' : null;
}

/**
 * Classify an HTTP error status + optional response body into an ErrorType.
 *
 * Rules:
 *  401               → KeyFault  (invalid/revoked key — immediate disable)
 *  429               → ServerFault (transient rate-limit — incremental circuit breaker)
 *  500 / 502 / 503   → KeyFault if body mentions quota/balance, else ServerFault
 *  400 / 403 / 404 / 422 → RequestFault (bad request or permission denial —
 *                      don't penalise the key; 403 MODEL_NOT_IN_PLAN is a plan
 *                      restriction, found live on commandcode)
 *  everything else   → ServerFault
 */
export function classifyHttpError(status: number, _body?: string): ErrorType {
  if (status === 401) {
    // opencode-go returns 401 ModelError for UNKNOWN MODELS (verified live:
    // a Model gpt-5.5 is not supported, with a valid key). That is a request
    // fault — penalising it would disable every key as the pool rotates.
    if (_body && /ModelError|not supported/i.test(_body)) return 'RequestFault';
    return 'KeyFault';
  }
  if (status === 429) return 'ServerFault';
  if (status === 400 || status === 403 || status === 404 || status === 422) return 'RequestFault';
  if (status === 500 || status === 502 || status === 503) {
    // Server errors: if the body hints at a quota/balance issue treat as KeyFault
    if (_body && /quota|balance|insufficient|limit/i.test(_body)) {
      return 'KeyFault';
    }
    return 'ServerFault';
  }
  return 'ServerFault';
}


