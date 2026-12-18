/**
 * types.ts — Provider abstraction for multi-provider API key support.
 *
 * A KeyProvider encapsulates everything saros needs to know about one
 * upstream API platform: how to recognize its keys structurally, how to
 * verify them with a cheap network ping (smoke test), where its usage
 * endpoint lives, and how to parse its usage response shape.
 */

export type ProviderId = 'opencode-go' | 'commandcode';

/** Result of a provider smoke test (key verification ping). */
export interface SmokeResult {
  /** Provider that ran the test. */
  provider: ProviderId;
  /**
   * - 'valid'      — key authenticated successfully (HTTP 200)
   * - 'invalid'    — upstream definitively rejected the key (401/403 auth)
   * - 'error'      — network/timeout/5xx; inconclusive, may retry
   */
  status: 'valid' | 'invalid' | 'error';
  /** HTTP status code when available. */
  httpStatus?: number;
  /** Human-readable detail (safe to show in the TUI — never the key). */
  detail?: string;
  /** Provider-specific extras (e.g. commandcode planId). */
  meta?: Record<string, string>;
}

/** Structural prefix check result. */
export type PrefixMatch = 'yes' | 'no' | 'maybe';

/**
 * Common interface every key provider implements.
 * All network methods must never log or echo the key itself.
 */
export interface KeyProvider {
  readonly id: ProviderId;
  /** Human-readable name for TUI output. */
  readonly displayName: string;
  /** Upstream base URL (HTTPS enforced by callers). */
  readonly baseUrl: string;
  /**
   * Canonical chat route prefix saros accepts from clients. Clients always
   * speak opencode-go shapes (/zen/go/v1/...); providers without a matching
   * upstream path get their requests remapped (see remapChatPath).
   */
  readonly chatBasePath: string;

  /**
   * Cheap structural check. 'yes' = prefix uniquely identifies this
   * provider, 'maybe' = prefix shared with another provider (empirical
   * smoke test required), 'no' = definitely not this provider's format.
   */
  quickMatch(key: string): PrefixMatch;

  /**
   * Verify a key with a cheap authenticated GET.
   * Implementations must use a read-only endpoint (no token spend).
   */
  smokeTest(key: string, timeoutMs?: number): Promise<SmokeResult>;

  /**
   * Usage/quota endpoint path for this provider (empty string when the
   * provider has no per-key usage API saros can query).
   */
  usagePath(): string;

  /**
   * Parse a usage response body into the shared KeyUsage shape.
   * Returns null when the body doesn't match this provider's contract.
   */
  parseUsageResponse(body: string): KeyUsage | null;

  /**
   * True when the provider accepts OpenAI's `stream_options.include_usage`
   * and reports token counts for streamed responses. The proxy then asks
   * for usage explicitly on streaming requests (unless the client set the
   * option itself), so per-key token accounting stays accurate.
   * Providers that reject unknown body fields must leave this unset.
   */
  readonly supportsStreamUsage?: boolean;

  /**
   * Header this provider uses to identify one conversation (upstream
   * routing + prompt-cache optimization). saros forwards a client-supplied
   * value untouched (validated when `clientSessionHeaders` declares the
   * contract) and derives a stable one from the conversation when the client
   * sends none — some harnesses only send it on a subset of their request
   * paths, and the upstream rejects the rest outright
   * (OpenCode Go: 400 `MissingSessionID`).
   */
  readonly sessionHeader?: string;

  /**
   * Extra client headers this upstream accepts as a conversation session id
   * (fallbacks when `sessionHeader` is absent). Declaring this list opts the
   * provider into the validated session-id contract (1..256 printable ASCII,
   * not literal "null"/"undefined"): the proxy takes the first valid value
   * among `[sessionHeader, ...clientSessionHeaders]` in list order (specific
   * headers before generic ones for CommandCode), forwards/copies it, drops
   * invalid session headers, and derives an id only when none is valid.
   * Providers without the list (OpenCode-Go) forward a non-empty client value
   * verbatim without validation.
   */
  readonly clientSessionHeaders?: readonly string[];

  /**
   * Reasoning-effort values this upstream accepts, lowercase. When present,
   * saros normalizes the client's `reasoning_effort` (and
   * `reasoning.effort`) to this vocabulary before forwarding, because some
   * gateways answer 400 for anything else (CommandCode rejects `minimal`,
   * which harnesses send). Providers that accept bespoke tiers (`fast`,
   * `thinking` on relays) or have no fixed vocabulary leave this unset and
   * receive the client's value untouched.
   */
  readonly reasoningEfforts?: readonly string[];

  /**
   * Extra headers this provider requires on upstream requests
   * (e.g. CommandCode CLI-identity headers). Called per request;
   * must not include Authorization (added by the proxy).
   */
  extraUpstreamHeaders?(): Record<string, string>;

  /**
   * Fetch this provider's live model catalog (OpenAI list shape).
   * Returns null when unavailable — callers fall back to bundled data.
   * Implementations must not require a valid key (catalogs are public).
   */
  fetchCatalog?(timeoutMs?: number): Promise<Array<Record<string, unknown>> | null>;

  /**
   * Load the catalog cache that routing reads (affinity, native ids) without
   * returning it. Never rejects. Used by the startup warm-up.
   */
  warmCatalog?(): Promise<void>;

  /**
   * Model-id affinity check for one endpoint (default: chat/completions).
   * Consulted BEFORE dispatching so a request naming a commandcode-only model
   * (e.g. a vendor-prefixed id) is not sent with an opencode-go key, and a
   * model served on another endpoint only is not sent where it fails.
   */
  modelAffinity(modelId: string, endpoint?: ModelEndpoint): ModelAffinity;

  /**
   * Affinity by bare model name (without vendor prefix), e.g. 'ds-v4-flash'
   * for 'deepseek/ds-v4-flash'. Providers whose catalogs use vendor-prefixed
   * ids match the bare name against their catalog's last path segment;
   * others return the same verdict as modelAffinity(id).
   * Enables cross-provider aliasing so shared models rotate across all keys.
   */
  modelAffinityByName?(bareName: string, endpoint?: ModelEndpoint): ModelAffinity;

  /**
   * Map a bare model name to this provider's native catalog id
   * ('deepseek-v4-flash' → 'deepseek/deepseek-v4-flash'), or null when the
   * catalog doesn't serve it. Backed by the provider's live catalog;
   * providers with 1:1 naming may return the input unchanged.
   */
  resolveNativeId?(bareName: string): string | null;
}

/** Completion endpoints a provider catalog can advertise for a model. */
export const MODEL_ENDPOINTS = ['/chat/completions', '/messages', '/responses'] as const;
export type ModelEndpoint = (typeof MODEL_ENDPOINTS)[number];

/** Completion endpoint of a request path; undefined for any other route. */
export function modelEndpointOf(path: string): ModelEndpoint | undefined {
  const route = path.replace(/^.*?\/v1(?=\/)/, '');
  return MODEL_ENDPOINTS.find(
    (endpoint) => route === endpoint || route.startsWith(`${endpoint}/`),
  );
}

/**
 * Model → provider affinity.
 *
 * 'yes' = the model id is (almost certainly) served by this provider,
 * 'no' = definitely not, 'maybe' = cannot be decided structurally — the
 * proxy tries matching providers first and falls back to any available key.
 * Used for request routing in mixed-provider key pools.
 */
export type ModelAffinity = 'yes' | 'no' | 'maybe';

/**
 * Shared usage shape used across providers (mirrors usage-client KeyUsage).
 * `usedPercent` is the monthly percentage of the key's own provider budget;
 * `exhausted` means any window is at 100% and the key must not serve traffic.
 */
export interface KeyUsage {
  /** Monthly used percent, or null when it cannot be derived. */
  usedPercent: number | null;
  exhausted: boolean;
  /** False when the payload carries no monthly percentage (CLI shows n/a). */
  monthlyAvailable: boolean;
  rollingPercent: number;
  weeklyPercent: number;
  monthlyPercent: number;
  rollingResetsAt?: string;
  weeklyResetsAt?: string;
  monthlyResetsAt?: string;
}
