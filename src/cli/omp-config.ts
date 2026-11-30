/**
 * omp-config.ts — oh-my-pi harness (omp) client configuration management.
 *
 * Reads, merges, and writes ~/.omp/agent/models.yml to add or update the
 * saros-proxy provider + model list. YAML format. Creates the file (and its
 * directories) when it does not exist, and preserves every user field except
 * `providers["saros-proxy"].models`.
 *
 * A provider that exists but is NOT empty is user-owned: if it has no
 * `baseUrl`, syncing stops with an error instead of guessing the endpoint.
 *
 * ~/.omp/agent/models.db is an auto-managed omp cache reconciled to
 * models.yml — it is never edited here.
 */

import { constants, readFileSync, writeFileSync, copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { toPiOmpModelArray } from './harness-models.js';
import { asRecord, isEmptyRecord, isNonEmptyString } from './config-shape.js';
import { logger } from '../logger.js';
import type { OpencodeConfigResult } from './opencode-config.js';

/** Default oh-my-pi config path: ~/.omp/agent/models.yml */
export function getDefaultOmpConfigPath(): string {
  return join(homedir(), '.omp', 'agent', 'models.yml');
}

const SAROS_PROVIDER_KEY = 'saros-proxy';

type LoadedOmpConfig = { config: Record<string, unknown>; exists: boolean };

/** Read the config, mapping ENOENT to an empty new file and invalid YAML to undefined. */
function loadOmpConfig(configPath: string): LoadedOmpConfig | undefined {
  let raw: string;
  try {
    raw = readFileSync(configPath, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { config: {}, exists: false };
    }
    throw err;
  }

  let parsed: unknown;
  try {
    parsed = parseYaml(raw);
  } catch {
    return undefined;
  }
  // An empty file parses to null — a valid fresh config, not an error.
  if (parsed === null || parsed === undefined) return { config: {}, exists: true };
  const config = asRecord(parsed);
  return config ? { config, exists: true } : undefined;
}

/** Saros-owned provider shape: fresh-provider defaults plus user overrides. */
function buildProvider(
  existing: Record<string, unknown>,
  modelsMap: Record<string, unknown>,
  port: number,
): Record<string, unknown> {
  const isNew = isEmptyRecord(existing);
  const freshCompat = isNew
    ? { supportsDeveloperRole: false, maxTokensField: 'max_tokens' }
    : {};
  // omp has no provider-level `name`.
  const freshStub = isNew
    ? { apiKey: 'not-used', auth: 'none', compat: freshCompat }
    : {};

  // saros owns `compat.supportsReasoningEffort`: the proxy forwards
  // reasoning_effort verbatim, and a stale `false` (pre-efforts sync
  // default) makes the harness omit the wire parameter entirely.
  const rawCompat = asRecord(existing.compat) ?? {};

  return {
    ...freshStub,
    ...existing,
    baseUrl: isNonEmptyString(existing.baseUrl)
      ? existing.baseUrl
      : `http://127.0.0.1:${port}/zen/go/v1`,
    api: typeof existing.api === 'string' ? existing.api : 'openai-completions',
    models: toPiOmpModelArray(modelsMap),
    compat: {
      ...freshCompat,
      ...rawCompat,
      supportsReasoningEffort: true,
    },
  };
}

/**
 * Sync the saros-proxy provider + model list into the oh-my-pi models.yml.
 *
 * @param modelsMap — Canonical model map (id → opencode-shaped entry)
 * @param port — Proxy port for a fresh provider's baseUrl (existing baseUrl wins)
 * @param options.configPath — Explicit config path (for testing)
 * @returns Result with success status and path; `created` when the file was written anew
 */
export function syncModelsToOmpConfig(
  modelsMap: Record<string, unknown>,
  port: number,
  options: { configPath?: string } = {},
): OpencodeConfigResult {
  const configPath = options.configPath ?? getDefaultOmpConfigPath();

  try {
    const loaded = loadOmpConfig(configPath);
    if (!loaded) {
      return {
        success: false,
        path: configPath,
        error: 'oh-my-pi config contains invalid YAML',
      };
    }
    const { config, exists } = loaded;

    const rawProviders = config.providers;
    const providers = asRecord(rawProviders);
    if (rawProviders !== undefined && !providers) {
      return {
        success: false,
        path: configPath,
        error: `omp config at ${configPath} has a malformed "providers" section`,
      };
    }
    const providerMap = providers ?? {};
    const rawExisting = providerMap[SAROS_PROVIDER_KEY];
    const existing = asRecord(rawExisting);
    if (rawExisting !== undefined && !existing) {
      return {
        success: false,
        path: configPath,
        error: `omp provider ${SAROS_PROVIDER_KEY} in ${configPath} is malformed`,
      };
    }
    if (existing && !isEmptyRecord(existing) && !isNonEmptyString(existing.baseUrl)) {
      return {
        success: false,
        path: configPath,
        error: `omp provider ${SAROS_PROVIDER_KEY} in ${configPath} has no baseUrl`,
      };
    }

    const isNew = !existing || isEmptyRecord(existing);
    providerMap[SAROS_PROVIDER_KEY] = buildProvider(existing ?? {}, modelsMap, port);
    config.providers = providerMap;

    if (!exists) {
      mkdirSync(dirname(configPath), { recursive: true });
    } else {
      // Backup before modifying (never overwrite an existing backup)
      const backupPath = `${configPath}.backup`;
      try {
        // COPYFILE_EXCL fails if the backup already exists — no check-then-act race
        copyFileSync(configPath, backupPath, constants.COPYFILE_EXCL);
      } catch {
        // Backup already exists — keep it
      }
    }

    // Write (YAML round-trip drops comments — consistent with JSONC rewrite)
    writeFileSync(configPath, stringifyYaml(config), 'utf-8');

    // Validate: re-read to ensure we didn't corrupt it
    try {
      parseYaml(readFileSync(configPath, 'utf-8'));
    } catch {
      const backupPath = `${configPath}.backup`;
      try {
        copyFileSync(backupPath, configPath);
      } catch {
        // No backup to restore — report the failure as-is
      }
      return {
        success: false,
        path: configPath,
        error: 'Failed to write valid YAML after sync. Restored from backup.',
      };
    }

    if (!exists) {
      logger.info('omp: created config at %s', configPath);
    } else if (isNew) {
      logger.info('omp: created %s provider in %s', SAROS_PROVIDER_KEY, configPath);
    }
    return { success: true, path: configPath, created: !exists };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { success: false, path: configPath, error: message };
  }
}
