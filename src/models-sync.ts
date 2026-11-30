/**
 * models-sync.ts — Auto-sync models from upstream to opencode.json.
 *
 * Tier 1 of the auto model discovery plan.
 * Fetches upstream model IDs, diffs against opencode.json, and adds
 * any missing models with minimal stubs.
 */

import { constants, existsSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import {
  getDefaultOpencodeConfigPath,
  hasOpencodeEndpoint,
  stripJsoncComments,
  updateOpencodeConfig,
} from './cli/opencode-config.js';
import { asRecord, isEmptyRecord } from './cli/config-shape.js';
import { DEFAULT_PORT, MODELS_DEV_PROVIDER_ID } from './constants.js';
import {
  extractProviderModels,
  fetchModelsDevProvider,
  pickModelsDevFields,
  resetModelsDevCache,
} from './models-dev.js';
import { loadModelsCatalog } from './models-catalog.js';
import { getModelsList } from './models-fetcher.js';
import { ensureEffortLadder } from './model-ladder.js';
import { logger } from './logger.js';
import type { ProxyConfig } from './config.js';
import type { OpencodeConfigResult } from './cli/opencode-config.js';

// ---------------------------------------------------------------------------
// Title-case helper
// ---------------------------------------------------------------------------

/**
 * Convert a model ID into a human-readable title.
 *
 * Splits on hyphens, capitalises the first letter of each segment,
 * and joins with spaces. Segments with 3 or fewer characters are
 * fully uppercased (e.g. "glm" → "GLM", "v2" → "V2").
 *
 * When a segment is purely numeric (e.g. "5", "3.7") it is attached
 * to the preceding word with a hyphen (e.g. "GLM-5").
 *
 * Letter-number boundaries are split when 3+ letters precede a digit
 * (e.g. "qwen3.7" → "Qwen 3.7").
 */
function toTitleCase(id: string): string {
  const parts = id.split('-');
  const titled: string[] = [];

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];

    // Purely numeric segments (e.g. "5", "3.7") attach to previous
    if (/^\d+(\.\d+)?$/.test(part)) {
      if (titled.length > 0) {
        titled[titled.length - 1] += '-' + part;
      } else {
        titled.push(part);
      }
      continue;
    }

    // Insert space before a digit when preceded by 3+ letters
    const expanded = part.replace(/([a-z]{3,})(\d)/gi, '$1 $2');
    const words = expanded.split(/\s+/);
    const processed = words.map((w: string) => {
      if (w.length <= 3) {
        // Words with uppercase letters or digits are codes/abbreviations → fully uppercase
        // All-lowercase letter-only short words → title-case (e.g. "new" → "New")
        if (/[A-Z0-9]/.test(w)) {
          return w.toUpperCase();
        }
        return w.charAt(0).toUpperCase() + w.slice(1);
      }
      return w.charAt(0).toUpperCase() + w.slice(1);
    });
    titled.push(processed.join(' '));
  }

  return titled.join(' ');
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Fetch model IDs from the upstream OpenCode-Go API.
 *
 * Calls `getModelsList(config)` to obtain the /v1/models response,
 * then extracts `data[].id` values.
 *
 * @param config — Proxy configuration
 * @returns Array of model ID strings, or empty array on any failure
 */
export async function fetchUpstreamModelIds(config: ProxyConfig): Promise<string[]> {
  try {
    const response = await getModelsList(config);
    const body: unknown = await response.json();

    if (typeof body !== 'object' || body === null) {
      logger.warn('fetchUpstreamModelIds: upstream response is not an object');
      return [];
    }

    const data = (body as Record<string, unknown>).data;
    if (!Array.isArray(data)) {
      logger.warn('fetchUpstreamModelIds: upstream response has no data array');
      return [];
    }

    return data
      .map((entry: unknown) => {
        if (typeof entry === 'object' && entry !== null) {
          return (entry as Record<string, unknown>).id as string;
        }
        return '';
      })
      .filter(Boolean) as string[];
  } catch (err) {
    logger.warn({ err }, 'fetchUpstreamModelIds: failed to fetch upstream models');
    return [];
  }
}

/**
 * Return model IDs from `upstream` that are NOT present in `current`.
 *
 * Preserves upstream order and deduplicates the result.
 *
 * @param current — Currently configured model IDs
 * @param upstream — Model IDs from the upstream API
 * @returns Missing model IDs (ordered and deduplicated)
 */
export function getMissingModels(current: string[], upstream: string[]): string[] {
  const currentSet = new Set(current);
  const seen = new Set<string>();
  const result: string[] = [];

  for (const id of upstream) {
    if (!currentSet.has(id) && !seen.has(id)) {
      seen.add(id);
      result.push(id);
    }
  }

  return result;
}

/**
 * Build a minimal model stub for use in opencode.json.
 *
 * Priority (first match wins):
 *   1. models.dev metadata (if provided and found for modelId)
 *   2. Bundled `assets/models.json` catalog
 *   3. Heuristic title-case of the ID with default limits
 *
 * @param modelId — The upstream model ID (e.g. "glm-5", "kimi-k2.7-code")
 * @param modelsDevMetadata — Optional map from models.dev (takes precedence)
 * @returns A stub object with `id`, `name`, `tool_call`, and `reasoning`
 */
export function buildMinimalStub(
  modelId: string,
  modelsDevMetadata?: Record<string, Record<string, unknown>>,
): Record<string, unknown> {
  // 1. models.dev metadata (highest priority)
  if (modelsDevMetadata && modelId in modelsDevMetadata) {
    const raw = modelsDevMetadata[modelId];
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      // Edge case: if the dev entry exists but has none of our safe fields,
      // the result is a valid { id } stub — Tiers 2/3 are intentionally skipped
      // because the model is "known" via dev metadata.
      const safe = pickModelsDevFields(raw);
      safe.id = modelId;
      // models.dev ships the ladder raw: 11 opencode-go models declare no
      // effort option (an empty array or a bare toggle). Copied verbatim, the
      // harness invents a ladder with `minimal`, which the gateways reject.
      return ensureEffortLadder(safe);
    }
  }

  // 2. `assets/models.json` bundled definitions
  const bundled = loadModelsCatalog();
  const known = bundled[modelId];
  if (known && typeof known === 'object' && !Array.isArray(known)) {
    // The bundle is generated from models.dev, so it carries the same gaps.
    return ensureEffortLadder({ ...(known as Record<string, unknown>), id: modelId });
  }

  // 3. Heuristic fallback with sensible defaults
  return ensureEffortLadder({
    id: modelId,
    name: toTitleCase(modelId),
    limit: { context: 262144, output: 65536 },
    tool_call: true,
    reasoning: true,
  });
}

/** Parse opencode.json/jsonc; throws on invalid JSON or a non-object document. */
function parseOpencodeConfigFile(configPath: string): Record<string, unknown> {
  const raw = readFileSync(configPath, 'utf-8');
  const clean = configPath.endsWith('.jsonc') ? stripJsoncComments(raw) : raw;
  const parsed: unknown = JSON.parse(clean);
  const config = asRecord(parsed);
  if (!config) throw new Error('opencode config is not a JSON object');
  return config;
}

/**
 * Read the set of currently configured model IDs from opencode.json.
 *
 * Extracts the keys of `provider["saros-proxy"].models`.
 *
 * @param configPath — Path to opencode.json
 * @returns Array of model ID strings, or empty array on any failure
 */
export function getModelsFromOpencodeConfig(configPath: string): string[] {
  try {
    if (!existsSync(configPath)) return [];
    const config = parseOpencodeConfigFile(configPath);
    const provider = asRecord(config.provider);
    const sarosProvider = asRecord(provider?.['saros-proxy']);
    const models = asRecord(sarosProvider?.models);
    return models ? Object.keys(models) : [];
  } catch {
    return [];
  }
}

/**
 * Add missing model stubs to the saros-proxy.models map in opencode.json.
 *
 * 1. Reads the config file.
 * 2. Ensures the `saros-proxy` provider exists and has an endpoint.
 * 3. Creates a `.backup` copy.
 * 4. Merges `buildMinimalStub(id)` for each missing ID.
 * 5. Writes the updated JSON.
 * 6. Validates the written file — restores from backup on failure.
 *
 * A missing or empty provider is created through the setup path
 * (`updateOpencodeConfig`), so syncing never writes a model list into a
 * provider that cannot reach the proxy. A non-empty provider without `npm`
 * and `options.baseURL` is user-owned: the sync fails naming the file.
 *
 * @param configPath — Path to opencode.json
 * @param missingIds — Model IDs to add
 * @param modelsDevMetadata — Optional models.dev metadata (passed to buildMinimalStub)
 * @param port — Proxy port used when the provider must be created
 * @returns Result with success status and optional error message
 */
export function addMissingModelsToOpencodeConfig(
  configPath: string,
  missingIds: string[],
  modelsDevMetadata?: Record<string, Record<string, unknown>>,
  port: number = DEFAULT_PORT,
): OpencodeConfigResult {
  try {
    if (!existsSync(configPath)) {
      return {
        success: false,
        error: `opencode config not found at ${configPath}`,
      };
    }

    let config: Record<string, unknown>;
    try {
      config = parseOpencodeConfigFile(configPath);
    } catch {
      return {
        success: false,
        error: 'Existing opencode config contains invalid JSON/JSONC',
      };
    }

    let provider = asRecord(config.provider);
    let rawSaros = provider?.['saros-proxy'];
    let sarosObj = asRecord(rawSaros);
    if (rawSaros !== undefined && !sarosObj) {
      return {
        success: false,
        path: configPath,
        error: 'saros-proxy provider config is malformed',
      };
    }

    // Missing or empty provider: the setup path writes the full shape, then
    // the upstream models it does not know yet are added below.
    if (!provider || !sarosObj || isEmptyRecord(sarosObj)) {
      const seeded = updateOpencodeConfig(port, { configPath });
      if (!seeded.success) return seeded;
      logger.info('opencode: created saros-proxy provider in %s', configPath);
      config = parseOpencodeConfigFile(configPath);
      provider = asRecord(config.provider);
      rawSaros = provider?.['saros-proxy'];
      sarosObj = asRecord(rawSaros);
    }

    if (!sarosObj) {
      return {
        success: false,
        path: configPath,
        error: 'saros-proxy provider config is missing or malformed',
      };
    }
    if (!hasOpencodeEndpoint(sarosObj)) {
      return {
        success: false,
        path: configPath,
        error: `opencode provider saros-proxy in ${configPath} has no npm or options.baseURL`,
      };
    }

    // Ensure models field exists
    if (!asRecord(sarosObj.models)) {
      sarosObj.models = {};
    }

    const models = asRecord(sarosObj.models) ?? {};

    let changed = false;

    // Add missing models
    if (missingIds.length > 0) {
      for (const id of missingIds) {
        models[id] = buildMinimalStub(id, modelsDevMetadata);
      }
      changed = true;
    }

    // Enrich existing models with models.dev metadata (add missing fields only)
    if (modelsDevMetadata) {
      for (const [id, model] of Object.entries(models)) {
        const devEntry = modelsDevMetadata[id];
        if (!devEntry || typeof devEntry !== 'object' || Array.isArray(devEntry)) continue;

        const additions = pickModelsDevFields(devEntry);
        const modelObj = model as Record<string, unknown>;
        let enriched = false;

        for (const key of Object.keys(additions)) {
          if (!(key in modelObj)) {
            modelObj[key] = additions[key];
            enriched = true;
          }
        }

        if (enriched) {
          changed = true;
        }
      }
    }

    // Nothing changed — skip backup and write
    if (!changed) {
      return { success: true, path: configPath, error: undefined, created: undefined };
    }

    // Backup before modifying (never overwrite existing backup)
    const backupPath = configPath + '.backup';
    try {
      copyFileSync(configPath, backupPath, constants.COPYFILE_EXCL);
    } catch {
      // Backup already exists — keep it
    }

    // Write updated config
    const json = JSON.stringify(config, null, 2);
    writeFileSync(configPath, json, 'utf-8');

    // Validate: re-read and parse to ensure we didn't corrupt it
    try {
      const verifyRaw = readFileSync(configPath, 'utf-8');
      JSON.parse(verifyRaw);
    } catch {
      // Restore from backup
      try {
        copyFileSync(backupPath, configPath);
      } catch {
        // No backup to restore — report the failure as-is
      }
      return {
        success: false,
        path: configPath,
        error: 'Failed to write valid JSON. Original file restored from backup.',
      };
    }

    return { success: true, path: configPath };
  } catch (err) {
    // Restore from backup if available
    const backupPath = configPath + '.backup';
    if (existsSync(backupPath)) {
      try {
        copyFileSync(backupPath, configPath);
      } catch {
        // Ignore restore errors — the backup file itself may be gone
      }
    }
    const message = err instanceof Error ? err.message : String(err);
    return { success: false, path: configPath, error: message };
  }
}

/**
 * Orchestrator: sync opencode.json models with upstream.
 *
 * Flow:
 *   fetchModelsDevMetadata()
 *   → fetchUpstreamModelIds(config)
 *   → getModelsFromOpencodeConfig(configPath)
 *   → getMissingModels(current, upstream)
 *   → addMissingModelsToOpencodeConfig(configPath, missing, devMetadata)
 *
 * @param config — Proxy configuration for upstream fetch
 * @param configPath — Path to opencode.json (defaults to platform default)
 * @returns Result with success status and optional error message
 */
export async function syncOpencodeModelsWithUpstream(
  config: ProxyConfig,
  configPath?: string,
): Promise<OpencodeConfigResult> {
  const path = configPath ?? getDefaultOpencodeConfigPath();

  // Fail fast: no upstream/models.dev network calls when there is nowhere to write.
  if (!existsSync(path)) {
    return { success: false, error: 'opencode config not found at ' + path };
  }

  // Best-effort fetch of models.dev metadata (never throws, null → undefined)
  const devMetadata = (await fetchModelsDevMetadata()) ?? undefined;

  const upstreamIds = await fetchUpstreamModelIds(config);
  if (upstreamIds.length === 0) {
    logger.warn('syncOpencodeModelsWithUpstream: no upstream models returned, skipping sync');
    return { success: false, error: 'No upstream models returned' };
  }

  const currentIds = getModelsFromOpencodeConfig(path);
  const missingIds = getMissingModels(currentIds, upstreamIds);

  if (missingIds.length > 0) {
    logger.info(
      'syncOpencodeModelsWithUpstream: adding %d missing models to opencode.json',
      missingIds.length,
    );
  }

  return addMissingModelsToOpencodeConfig(path, missingIds, devMetadata, config.port);
}

// ---------------------------------------------------------------------------
// models.dev metadata fetching
// ---------------------------------------------------------------------------

/**
 * Extract the opencode-go provider's models from a models.dev API response.
 *
 * Thin delegate: per-provider extraction lives in `models-dev.ts`.
 *
 * @param parsed — Parsed models.dev JSON object (result of `JSON.parse`)
 * @returns Model ID → metadata map, or empty object if provider not found
 */
export function extractOpencodeGoModels(
  parsed: Record<string, unknown>,
): Record<string, Record<string, unknown>> {
  return extractProviderModels(parsed, MODELS_DEV_PROVIDER_ID);
}

/**
 * Fetch opencode-go metadata from models.dev.
 *
 * Never throws — returns null on any failure, `{}` when the provider is absent.
 * The TTL cache is shared with every other provider slice.
 */
export async function fetchModelsDevMetadata(): Promise<Record<string, Record<string, unknown>> | null> {
  return fetchModelsDevProvider(MODELS_DEV_PROVIDER_ID);
}

/** Clear the models.dev in-memory cache (test helper). */
export function resetModelsDevCacheState(): void {
  resetModelsDevCache();
}
