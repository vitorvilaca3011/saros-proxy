/**
 * harness-models.ts — Shared model-shape helpers for pi/omp harness configs.
 *
 * Transforms the canonical saros model map (opencode-shaped entries:
 * { id, name, tool_call, reasoning, limit:{context,output},
 *   modalities:{input,output}, cost? }) into the array shape the pi and
 * oh-my-pi harnesses expect, and builds that canonical map from the live
 * upstream + models.dev metadata (falling back to bundled `assets/models.json`).
 */

import type { ProxyConfig } from '../config.js';
import { loadModelsFromJson } from './opencode-config.js';
import { buildMinimalStub, fetchModelsDevMetadata, fetchUpstreamModelIds } from '../models-sync.js';
import {
  collidingBareNames,
  fetchModelsDevProvider,
  findProviderModel,
  pickModelsDevFields,
  warnModelsMetadataUnavailable,
} from '../models-dev.js';
import type { ModelsDevModelMap } from '../models-dev.js';
import { loadModelsCatalog } from '../models-catalog.js';
import { ensureEffortLadder } from '../model-ladder.js';
import { logger } from '../logger.js';
import { allProviders, getProvider, inferProvider } from '../providers/index.js';
import type { KeyProvider, ProviderId } from '../providers/index.js';

/**
 * Suffix for provider-specific model ids in synced harness configs.
 * Commandcode-only models (vendor/model) are exposed to harnesses
 * as `<id>@commandcode`; the proxy strips the suffix on the way upstream.
 */
export const PROVIDER_MODEL_SUFFIX = '@';

export interface PiOmpModel {
  id: string;
  name: string;
  reasoning: boolean;
  input: ('text' | 'image')[];
  contextWindow: number;
  maxTokens: number;
  cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
  /** Explicit thinking surface (pi/omp schema). Absent → harness infers one. */
  thinking?: { mode: 'effort'; efforts: string[] };
}

/** Canonical effort vocabulary, least → most intensive (pi/omp schema). */
const EFFORT_ORDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

/**
 * Extract the effort ladder from models.dev `reasoning_options`
 * (`[{ type: 'effort', values: [...] }]`). Keeps only values in the pi/omp
 * thinking schema vocabulary; deduplicates and orders least → most intensive.
 */
function parseEfforts(entry: Record<string, unknown>): string[] {
  const options = entry.reasoning_options;
  if (!Array.isArray(options)) return [];
  const found = new Set<string>();
  for (const option of options) {
    if (!option || typeof option !== 'object' || Array.isArray(option)) continue;
    if ((option as Record<string, unknown>).type !== 'effort') continue;
    const values = (option as Record<string, unknown>).values;
    if (!Array.isArray(values)) continue;
    for (const value of values) {
      if (typeof value === 'string') found.add(value);
    }
  }
  return EFFORT_ORDER.filter((effort) => found.has(effort));
}

/**
 * Transform one canonical (opencode-shaped) model entry into the
 * pi/omp model shape. Unknown metadata falls back to safe defaults
 * (262144 context, 65536 output, text-only input, reasoning off).
 */
export function toPiOmpModel(entry: Record<string, unknown>): PiOmpModel {
  const limit = (entry.limit ?? {}) as Record<string, unknown>;
  const modalities = (entry.modalities ?? {}) as Record<string, unknown>;
  const rawInput = Array.isArray(modalities.input) ? (modalities.input as string[]) : [];
  const input = rawInput.filter((m): m is 'text' | 'image' => m === 'text' || m === 'image');
  const id = typeof entry.id === 'string' ? entry.id : '';
  const model: PiOmpModel = {
    id,
    name: typeof entry.name === 'string' ? entry.name : id,
    reasoning: entry.reasoning === true,
    input: input.length > 0 ? input : ['text'],
    contextWindow: typeof limit.context === 'number' ? limit.context : 262144,
    maxTokens: typeof limit.output === 'number' ? limit.output : 65536,
  };

  // Explicit thinking metadata: models.dev effort options → pi/omp
  // `thinking.efforts`. Without it the harness infers a generic ladder that
  // can disagree with the model's real contract (e.g. ox-alpha only accepts
  // low/high/max).
  if (model.reasoning) {
    const efforts = parseEfforts(entry);
    if (efforts.length > 0) model.thinking = { mode: 'effort', efforts };
  }

  // Cost is optional; accept both camelCase (pi/omp) and snake_case (models.dev).
  const rawCost = entry.cost as Record<string, unknown> | undefined;
  if (rawCost && typeof rawCost === 'object' && !Array.isArray(rawCost)) {
    const { input: ci, output: co } = rawCost;
    if (typeof ci === 'number' && typeof co === 'number') {
      const cacheRead = rawCost.cacheRead ?? rawCost.cache_read ?? 0;
      const cacheWrite = rawCost.cacheWrite ?? rawCost.cache_write ?? 0;
      model.cost = {
        input: ci,
        output: co,
        cacheRead: typeof cacheRead === 'number' ? cacheRead : 0,
        cacheWrite: typeof cacheWrite === 'number' ? cacheWrite : 0,
      };
    }
  }

  return model;
}

/** Transform the canonical model map into a pi/omp `models` array. */
export function toPiOmpModelArray(models: Record<string, unknown>): PiOmpModel[] {
  return Object.values(models).map((entry) => toPiOmpModel(entry as Record<string, unknown>));
}

/**
 * Normalize a provider model id to its bare name for cross-provider
 * matching: 'deepseek/deepseek-v4-flash' → 'deepseek-v4-flash';
 * 'glm-5' → 'glm-5'. Case- and separator-insensitive.
 */
export function bareModelName(modelId: string): string {
  const last = modelId.split('/').pop() ?? modelId;
  return last.toLowerCase().replaceAll('_', '-');
}

/**
 * Annotate a display name with how many keys can serve the model,
 * e.g. "DeepSeek V4 Flash (3)". Communicates rotation width: '(3)' rotates
 * across 3 accounts (possibly cross-provider), '(1)' is a single key.
 * A null count means a provider's affinity is unknown: omit the suffix rather
 * than printing a misleading count.
 */
export function annotateName(name: string, keyCount: number | null): string {
  if (keyCount === null || keyCount <= 0) return name;
  return `${name} (${keyCount})`;
}

/**
 * Count how many of the user's keys can serve a bare model name.
 *
 * The owning provider (whose catalog the entry came from) always serves it.
 * Every OTHER provider must claim the model definitively ('yes' via
 * bare-name/affinity check). A 'maybe' makes the count unknown (null) rather
 * than silently undercounting it: blanket-maybe/open-catalog providers would
 * overcount models they don't actually have (e.g. claude-*) if counted, and a
 * definitive '(1)' on a two-key pool is misleading. 'no' still excludes the
 * key from the count.
 */
function countServingKeys(
  config: ProxyConfig,
  bareName: string,
  owner: ProviderId,
  unavailable?: Set<string>,
): number | null {
  let count = 0;
  for (const k of config.keys ?? []) {
    const provider = getProvider(inferProvider(k));
    if (!provider) continue;
    if (provider.id === owner) {
      count++;
      continue;
    }
    const verdict = provider.modelAffinityByName
      ? provider.modelAffinityByName(bareName)
      : provider.modelAffinity(bareName);
    if (verdict === 'maybe') {
      unavailable?.add(`${provider.id} catalog`);
      return null;
    }
    if (verdict === 'yes') count++;
  }
  return count;
}

/**
 * Bundled `assets/models.json` entry for a provider-native id, when present.
 *
 * Exact id first, then bare name: the live catalog prefixes ids
 * ('deepseek/deepseek-v4-pro') while the bundle keys the bare model
 * ('deepseek-v4-pro').
 */
function bundledModel(nativeId: string): Record<string, unknown> | undefined {
  const catalog = loadModelsCatalog();
  const direct = catalog[nativeId];
  if (typeof direct === 'object' && direct !== null && !Array.isArray(direct)) {
    return direct as Record<string, unknown>;
  }

  const bare = bareModelName(nativeId);
  const colliding = collidingBareNames(catalog, bareModelName);
  for (const [id, entry] of Object.entries(catalog)) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
    const candidate = bareModelName(id);
    if (candidate === bare && !colliding.has(candidate)) return entry as Record<string, unknown>;
  }
  return undefined;
}

/**
 * Map one provider-catalog entry into the canonical opencode-shaped entry.
 *
 * Metadata priority (first match wins):
 *   1. models.dev slice of the owning provider (exact id, then bare name)
 *   2. bundled `assets/models.json`
 *   3. the live catalog's own fields, then safe defaults
 *
 * Providers always keep their `owned_by` hint and the entry id carries the
 * `@provider` routing suffix. A model absent from models.dev and the bundle
 * still surfaces — enrichment never drops it.
 */
function providerCatalogToCanonical(
  modelId: string,
  nativeId: string,
  entry: Record<string, unknown>,
  keyCount: number | null,
  devModels: ModelsDevModelMap,
): Record<string, unknown> {
  const devEntry = findProviderModel(devModels, nativeId);
  const bundled = devEntry ? undefined : bundledModel(nativeId);
  const catalogName = typeof entry.name === 'string' ? entry.name : modelId;

  let canonical: Record<string, unknown>;
  if (devEntry) {
    canonical = { ...pickModelsDevFields(devEntry), id: modelId };
  } else if (bundled) {
    canonical = { ...bundled, id: modelId };
  } else {
    const context = typeof entry.context_length === 'number' ? entry.context_length : undefined;
    canonical = {
      id: modelId,
      name: catalogName,
      tool_call: true,
      reasoning: true,
      limit: {
        context: context ?? 262144,
        output: 65536,
      },
      modalities: { input: ['text'], output: ['text'] },
    };
  }

  // models.dev (and the bundle generated from it) sometimes marks a model
  // `reasoning: true` with an empty ladder or a toggle only. Copied verbatim,
  // that absence lets the harness invent a ladder with `minimal`, which the
  // CommandCode gateway rejects — declare the conservative ladder instead.
  ensureEffortLadder(canonical);

  canonical.name = annotateName(
    typeof canonical.name === 'string' ? canonical.name : catalogName,
    keyCount,
  );
  if (typeof entry.owned_by === 'string') canonical.owned_by = entry.owned_by;
  return canonical;
}

/**
 * Fetch model entries from the given providers and merge them into the map.
 *
 * Cross-provider aliasing: when a provider catalog serves the SAME model
 * under a different id (bare name matches an existing entry — e.g.
 * 'deepseek/deepseek-v4-flash' on commandcode vs 'deepseek-v4-flash' on
 * opencode-go), the existing entry gains the new provider as an alias:
 * requests naming either id rotate across all serving keys.
 *
 * Provider-only models (unique vendor ids) are added as
 * `<id>@<providerId>` suffixed entries.
 *
 * Two ids in the SAME catalog that normalize to one bare name are ambiguous:
 * the first stays canonical and the second aliases onto it (unchanged
 * behavior), but the pair is warned about once per build instead of the
 * second model's metadata being discarded silently. Cross-provider matches
 * are intentional and stay silent.
 *
 * Only providers the user actually has keys for are merged: exposing
 * provider-only models without a usable key would create broken entries in
 * harness configs.
 */
async function appendProviderCatalogModels(
  map: Record<string, unknown>,
  existingIds: Set<string>,
  config: ProxyConfig,
  unavailable: Set<string>,
): Promise<void> {
  const configured = new Set<ProviderId>((config.keys ?? []).map((k) => inferProvider(k)));
  const providers = allProviders().filter(
    (p): p is KeyProvider & { fetchCatalog: NonNullable<KeyProvider['fetchCatalog']> } =>
      configured.has(p.id) && typeof p.fetchCatalog === 'function',
  );

  // Bare-name index of what's already in the map (from the primary upstream)
  const byBareName = new Map<string, string>();
  // Ambiguity reports are deduplicated two ways:
  //  - reportedCatalogBares assumes one catalog per owner (ALL_PROVIDERS has
  //    unique ids) and reports a bare name once per catalog, so 3+ colliding
  //    ids are one finding rather than one warning per extra colliding id.
  //    It is marked before the pair check: otherwise the mirrored catalog
  //    would return on the pair and later re-report the same group.
  //  - reportedPairs reports the same id pair once per build even when the
  //    upstream list and a provider catalog expose it twice (opencode-go
  //    mirrors the upstream /models endpoint). When two providers serve the
  //    same pair, the owner in the log is the first provider processed
  //    (allProviders order): every catalog fetch is awaited before processing.
  // Both keys join with NUL. Ids come from URL path segments, so NUL is not
  // reachable and the join is collision-free; JSON.stringify is unnecessary.
  const reportedPairs = new Set<string>();
  const reportedCatalogBares = new Set<string>();
  const warnAmbiguous = (bare: string, firstId: string, secondId: string, owner: string): void => {
    const pairKey = [firstId, secondId].sort().join('\u0000');
    const catalogKey = `${owner}\u0000${bare}`;
    if (reportedCatalogBares.has(catalogKey)) return;
    reportedCatalogBares.add(catalogKey);
    if (reportedPairs.has(pairKey)) return;
    reportedPairs.add(pairKey);
    logger.warn(
      'ambiguous bare name "%s" in the %s catalog: "%s" and "%s" normalize to it',
      bare,
      owner,
      firstId,
      secondId,
    );
  };
  // Index insertion is first-wins (unchanged); the helper reports the pairs
  // that used to lose their entry silently.
  const indexBareName = (index: Map<string, string>, id: string, owner: string): void => {
    const bare = bareModelName(id);
    const firstId = index.get(bare);
    if (firstId === undefined) index.set(bare, id);
    else if (firstId !== id) warnAmbiguous(bare, firstId, id, owner);
  };
  for (const id of existingIds) indexBareName(byBareName, id, 'upstream');

  // Fetch every provider catalog and models.dev slice before processing any
  // entries. Counting a model's serving keys reads the other providers'
  // affinity caches, so processing one catalog while another fetch is still
  // in flight would see 'maybe' and drop the count on a healthy pool.
  const fetched = await Promise.all(
    providers.map(async (provider) => {
      const [catalog, slice] = await Promise.all([
        provider.fetchCatalog(),
        fetchModelsDevProvider(provider.id),
      ]);
      return { provider, catalog, slice };
    }),
  );

  for (const { provider, catalog, slice } of fetched) {
    if (slice === null) unavailable.add('models.dev');
    if (!catalog) {
      unavailable.add(`${provider.id} catalog`);
      continue;
    }
    const devModels = slice ?? {};
    // Raw ids already seen in THIS catalog, by bare name. A repeat means the
    // catalog itself is ambiguous — the cross-provider map below would
    // otherwise alias the second id onto the first without a trace.
    const catalogBareIds = new Map<string, string>();
    for (const entry of catalog) {
      const rawId = typeof entry.id === 'string' ? entry.id : '';
      if (!rawId) continue;
      indexBareName(catalogBareIds, rawId, provider.id);
      const bare = bareModelName(rawId);
      const existingId = byBareName.get(bare);
      if (existingId) {
        // Same model served by both providers → alias it onto the existing
        // entry so either id routes to the full serving key pool.
        const entryRec = map[existingId] as Record<string, unknown>;
        const aliases = Array.isArray(entryRec?.aliases)
          ? (entryRec.aliases as string[])
          : [];
        if (!aliases.includes(rawId)) aliases.push(rawId);
        entryRec.aliases = aliases;
        continue;
      }
      if (provider.modelAffinity(rawId) !== 'yes') continue; // not uniquely claimable
      const suffixedId = `${rawId}${PROVIDER_MODEL_SUFFIX}${provider.id}`;
      if (existingIds.has(suffixedId)) continue;
      existingIds.add(suffixedId);
      byBareName.set(bare, suffixedId);
      map[suffixedId] = providerCatalogToCanonical(
        suffixedId,
        rawId,
        entry,
        countServingKeys(config, bare, provider.id, unavailable),
        devModels,
      );
    }
  }
}

/**
 * Build the canonical model map (id → opencode-shaped entry).
 *
 * Live path (config provided, not offline): fetch upstream model IDs and
 * enrich each with models.dev metadata via buildMinimalStub, then append
 * provider-specific catalog models (@commandcode etc.) enriched from that
 * provider's own models.dev slice. Falls back to the bundled
 * `assets/models.json` when the upstream fetch yields nothing.
 * Offline path (or no config): bundled `assets/models.json` only.
 */
export async function buildCanonicalModels(
  config?: ProxyConfig,
  opts?: { offline?: boolean },
): Promise<Record<string, unknown>> {
  if (opts?.offline || !config) {
    return loadModelsFromJson();
  }

  let ids: string[] | null = null;
  try {
    ids = await fetchUpstreamModelIds(config);
  } catch {
    ids = null;
  }

  const unavailable = new Set<string>();
  const meta = await fetchModelsDevMetadata();
  if (meta === null) unavailable.add('models.dev');

  if (ids && ids.length > 0) {
    const map: Record<string, unknown> = {};
    const seen = new Set<string>();
    for (const id of ids) {
      map[id] = buildMinimalStub(id, meta ?? undefined);
      seen.add(id);
    }
    await appendProviderCatalogModels(map, seen, config, unavailable);
    // Rotation-width annotation on the primary (opencode-go) entries:
    // "DeepSeek V4 Flash (3)" = 3 keys can serve this model.
    for (const [id, entry] of Object.entries(map)) {
      if (id.includes(PROVIDER_MODEL_SUFFIX)) continue;
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        const rec = entry as Record<string, unknown>;
        if (typeof rec.name === 'string') {
          rec.name = annotateName(
            rec.name,
            countServingKeys(config, bareModelName(id), 'opencode-go', unavailable),
          );
        }
      }
    }
    warnModelsMetadataUnavailable(unavailable);
    return map;
  }

  warnModelsMetadataUnavailable(unavailable);
  return loadModelsFromJson();
}
