/**
 * opencode-config.ts — OpenCode client configuration management.
 *
 * Handles reading, merging, and writing the user's opencode.json
 * or opencode.jsonc to add or update the proxy provider configuration.
 */

import { constants, existsSync, readFileSync, writeFileSync, copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { loadModelsCatalog, parseCatalogObject } from '../models-catalog.js';
import { resolveSarosStateDir } from '../config.js';
import { asRecord, isEmptyRecord, isNonEmptyString } from './config-shape.js';
import { DEFAULT_PORT } from '../constants.js';
import { logger } from '../logger.js';

// ---------------------------------------------------------------------------
// JSONC support
// ---------------------------------------------------------------------------

/**
 * Strip JSONC comments (both single-line and multi-line) from a string,
 * preserving string contents. JSONC allows comments that JSON does not.
 */
export function stripJsoncComments(text: string): string {
  const result: string[] = [];
  let i = 0;
  const len = text.length;

  while (i < len) {
    const ch = text[i];

    // Handle strings — preserve everything inside
    if (ch === '"') {
      let s = '"';
      i++;
      while (i < len) {
        const c = text[i];
        s += c;
        if (c === '\\') {
          i++;
          if (i < len) { s += text[i]; i++; }
        } else if (c === '"') {
          i++;
          break;
        } else {
          i++;
        }
      }
      result.push(s);
      continue;
    }

    // Handle single-line comment
    if (ch === '/' && i + 1 < len && text[i + 1] === '/') {
      i += 2;
      while (i < len && text[i] !== '\n') i++;
      continue;
    }

    // Handle multi-line comment
    if (ch === '/' && i + 1 < len && text[i + 1] === '*') {
      i += 2;
      while (i < len) {
        if (text[i] === '*' && i + 1 < len && text[i + 1] === '/') {
          i += 2;
          break;
        }
        i++;
      }
      continue;
    }

    result.push(ch);
    i++;
  }

  return result.join('');
}

/**
 * Parse opencode JSON/JSONC text and require a top-level object.
 *
 * Arrays and scalars are valid JSON but cannot hold a `provider` section:
 * mutating one and serializing it back silently drops the added keys, so the
 * parser rejects them instead of reporting a false success.
 */
export function parseOpencodeConfig(
  raw: string,
  options: { jsonc?: boolean; path?: string } = {},
): Record<string, unknown> {
  const clean = options.jsonc ? stripJsoncComments(raw) : raw;
  const parsed: unknown = JSON.parse(clean);
  const config = asRecord(parsed);
  if (!config) {
    const where = options.path ? ` at ${options.path}` : '';
    throw new Error(`opencode config${where} must be a JSON object`);
  }
  return config;
}

/** Read and parse an opencode JSON/JSONC config file. */
export function readOpencodeConfigFile(path: string): Record<string, unknown> {
  return parseOpencodeConfig(readFileSync(path, 'utf-8'), {
    jsonc: path.endsWith('.jsonc'),
    path,
  });
}

// ---------------------------------------------------------------------------
// Path detection
// ---------------------------------------------------------------------------

/** Return the default opencode config path for the current platform.
 *
 * Detects `opencode.jsonc` vs `opencode.json` — prefers `.jsonc` if it
 * exists (modern OpenCode default), falls back to `.json`, and defaults
 * to `.jsonc` for new setups.
 */
export function getDefaultOpencodeConfigPath(): string {
  const home = homedir();
  const dir = join(home, '.config', 'opencode');
  const jsoncPath = join(dir, 'opencode.jsonc');
  const jsonPath = join(dir, 'opencode.json');

  if (existsSync(jsoncPath)) return jsoncPath;
  if (existsSync(jsonPath)) return jsonPath;
  return jsoncPath; // default to jsonc for new installs
}

/** Return the path to models.json in the saros state directory. */
export function getModelsJsonPath(): string {
  return join(resolveSarosStateDir(), 'models.json');
}

/**
 * Load models from models.json, falling back to bundled defaults.
 * A malformed user file is logged, not silently ignored.
 * @param configPath — Explicit path to models.json (optional, for testing)
 */
export function loadModelsFromJson(configPath?: string): Record<string, unknown> {
  const path = configPath ?? getModelsJsonPath();
  if (existsSync(path)) {
    try {
      return parseCatalogObject(readFileSync(path, 'utf-8'));
    } catch (err) {
      logger.warn({ err, path }, 'models.json is not a valid catalog; using the bundled one');
    }
  }
  // Fallback: use the bundled catalog
  return loadModelsCatalog();
}

// ---------------------------------------------------------------------------
// Result type
// ---------------------------------------------------------------------------

export interface OpencodeConfigResult {
  success: boolean;
  path?: string;
  created?: boolean;
  error?: string;
}

// ---------------------------------------------------------------------------
// Core update function
// ---------------------------------------------------------------------------

/**
 * Update or create the user's opencode.json with the proxy provider.
 *
 * @param port — The proxy port to use in baseURL
 * @param options.configPath — Explicit path to opencode.json (optional)
 * @returns Result object with success status and path
 */
export function updateOpencodeConfig(
  port: number,
  options: { configPath?: string } = {},
): OpencodeConfigResult {
  const configPath = options.configPath ?? getDefaultOpencodeConfigPath();

  try {
    let config: Record<string, unknown>;
    let created = false;

    if (existsSync(configPath)) {
      // Read existing config (supports JSONC)
      let raw: string;
      try {
        raw = readFileSync(configPath, 'utf-8');
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { success: false, path: configPath, error: message };
      }

      try {
        config = parseOpencodeConfig(raw, {
          jsonc: configPath.endsWith('.jsonc'),
          path: configPath,
        });
      } catch (err) {
        return {
          success: false,
          path: configPath,
          error: err instanceof SyntaxError
            ? 'Existing opencode config contains invalid JSON/JSONC. Please fix it manually.'
            : err instanceof Error ? err.message : String(err),
        };
      }
    } else {
      // Create new config
      config = {};
      created = true;

      // Ensure parent directories exist
      const dir = dirname(configPath);
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true });
      }
    }

    // Build provider configuration (models from bundled `assets/models.json`)
    const providerConfig = {
      npm: '@ai-sdk/openai-compatible',
      name: 'Saros',
      options: {
        baseURL: `http://127.0.0.1:${port}/zen/go/v1`,
        apiKey: 'not-used',
      },
      models: loadModelsFromJson(),
    };

    // Merge into existing config, preserving any user customizations.
    // A defined non-object `provider` is malformed user data, not "absent":
    // overwriting it would destroy whatever the user kept there.
    const rawProvider = config.provider;
    const existingProvider = asRecord(rawProvider);
    if (rawProvider !== undefined && !existingProvider) {
      return {
        success: false,
        path: configPath,
        error: `Existing opencode config at ${configPath} has a malformed "provider" section`,
      };
    }
    const providerMap = existingProvider ?? {};
    const existingSaros = asRecord(providerMap['saros-proxy']) ?? {};
    config.provider = {
      ...providerMap,
      'saros-proxy': {
        ...providerConfig,
        ...existingSaros,       // user wins for non-models fields; models always synced from bundled source
        models: providerConfig.models, // always sync models from bundled source
      },
    };

    // Backup before modifying (never overwrite an existing backup)
    if (!created) {
      const backupPath = `${configPath}.backup`;
      if (!existsSync(backupPath)) {
        copyFileSync(configPath, backupPath);
      }
    }

    // Write updated config
    const json = JSON.stringify(config, null, 2);
    writeFileSync(configPath, json, 'utf-8');

    // Validate: re-read and parse to ensure we didn't corrupt it
    try {
      const verifyRaw = readFileSync(configPath, 'utf-8');
      JSON.parse(verifyRaw);
    } catch {
      // Restore from backup if available
      const backupPath = `${configPath}.backup`;
      try {
        copyFileSync(backupPath, configPath);
        return {
          success: false,
          path: configPath,
          error: 'Failed to write valid JSON. Original file restored from backup.',
        };
      } catch {
        return {
          success: false,
          path: configPath,
          error: 'Failed to write valid JSON. No backup available to restore.',
        };
      }
    }

    return { success: true, path: configPath, created };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { success: false, path: configPath, error: message };
  }
}

// ---------------------------------------------------------------------------
// Manual config snippet (for users who decline automatic setup)
// ---------------------------------------------------------------------------

/**
 * Whether the saros-proxy provider names a reachable endpoint. A provider
 * without these fields cannot talk to the proxy, so writing only `models`
 * would report success for a broken config.
 */
export function hasOpencodeEndpoint(provider: Record<string, unknown>): boolean {
  const options = asRecord(provider.options);
  return isNonEmptyString(provider.npm) && isNonEmptyString(options?.baseURL);
}

/**
 * Sync models from models.json into an opencode.json.
 * Only replaces the `saros-proxy.models` field — preserves everything else.
 *
 * When the file or the provider is missing (or the provider is empty),
 * delegates to `updateOpencodeConfig` so the setup path creates the complete
 * provider instead of failing. A non-empty provider without `npm` and
 * `options.baseURL` is user-owned and rejected: only the model list is
 * ever synced into a working provider.
 *
 * @param options.configPath — Explicit path to opencode.json (optional, for testing)
 * @param options.modelsPath — Explicit path to models.json (optional, for testing)
 * @param options.port — Proxy port used when the provider must be created
 * @returns Result object with success status and path
 */
export function syncModelsToOpencodeConfig(
  options: { configPath?: string; modelsPath?: string; port?: number } = {},
): OpencodeConfigResult {
  const configPath = options.configPath ?? getDefaultOpencodeConfigPath();
  const port = options.port ?? DEFAULT_PORT;

  if (!existsSync(configPath)) {
    const seeded = updateOpencodeConfig(port, { configPath });
    if (seeded.success) logger.info('opencode: created config at %s', configPath);
    return seeded;
  }

  try {
    const config = readOpencodeConfigFile(configPath);

    const rawProvider = config.provider;
    const provider = asRecord(rawProvider);
    if (rawProvider !== undefined && !provider) {
      return {
        success: false,
        path: configPath,
        error: `opencode config at ${configPath} has a malformed "provider" section`,
      };
    }
    const rawSaros = provider?.['saros-proxy'];
    const sarosProvider = asRecord(rawSaros);
    if (rawSaros !== undefined && !sarosProvider) {
      return { success: false, path: configPath, error: 'saros-proxy provider config is malformed' };
    }

    // Missing or empty provider: the setup path owns its full shape.
    if (!provider || !sarosProvider || isEmptyRecord(sarosProvider)) {
      const seeded = updateOpencodeConfig(port, { configPath });
      if (seeded.success) {
        logger.info('opencode: created saros-proxy provider in %s', configPath);
      }
      return seeded;
    }

    if (!hasOpencodeEndpoint(sarosProvider)) {
      return {
        success: false,
        path: configPath,
        error: `opencode provider saros-proxy in ${configPath} has no npm or options.baseURL`,
      };
    }

    // Backup before modifying (never overwrite existing backup)
    const backupPath = `${configPath}.backup`;
    try {
      copyFileSync(configPath, backupPath, constants.COPYFILE_EXCL);
    } catch {
      // Backup already exists — keep it
    }

    // Load models from models.json (source of truth)
    sarosProvider.models = loadModelsFromJson(options.modelsPath);

    // Write
    const json = JSON.stringify(config, null, 2);
    writeFileSync(configPath, json, 'utf-8');

    // Validate: re-read to ensure we didn't corrupt it
    try {
      const verifyRaw = readFileSync(configPath, 'utf-8');
      JSON.parse(verifyRaw);
    } catch {
      try {
        copyFileSync(backupPath, configPath);
        return {
          success: false,
          path: configPath,
          error: 'Failed to write valid JSON after sync. Restored from backup.',
        };
      } catch {
        return {
          success: false,
          path: configPath,
          error: 'Failed to write valid JSON after sync. No backup available to restore.',
        };
      }
    }

    return { success: true, path: configPath };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { success: false, path: configPath, error: message };
  }
}

/**
 * Generate a manual configuration snippet that users can paste.
 */
export function generateManualConfigSnippet(port: number): string {
  const models = loadModelsFromJson();
  const providerConfig = {
    npm: '@ai-sdk/openai-compatible',
      name: 'Saros',
      options: {
        baseURL: `http://127.0.0.1:${port}/zen/go/v1`,
        apiKey: 'not-used',
      },
      models,
    };

  return JSON.stringify({
    provider: {
      'saros-proxy': providerConfig,
    },
  }, null, 2);
}
