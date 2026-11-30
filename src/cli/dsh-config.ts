/**
 * dsh-config.ts — DeepSeek Harness (dsh) sync target.
 *
 * Updates the saros-proxy provider's model list inside the dsh profile's
 * patch layer (~/.dsh/profiles/web/cordis.patch.yml), row id `llm-pi-ai`.
 * dsh model entries use the pi/omp field names plus a `reasoningEfforts`
 * map ({ 'off': null, high: 'high', … }) instead of pi/omp's `thinking`
 * object — the transformer here converts the canonical entries.
 *
 * Creates the patch layer when it does not exist, and the `llm-pi-ai` row /
 * `saros-proxy` provider when they are missing. Every other provider row
 * (commandcode, commandcode-anthropic, agent-default-model, MCP inserts),
 * every other row of the array, and all user fields are preserved. Leading
 * comment lines are re-emitted verbatim (the patch file documents its `!!js`
 * allowance in a comment). cordis.yml is NEVER touched (dsh rewrites it empty
 * at every boot).
 *
 * A provider that exists but is NOT empty is user-owned: if it has no
 * `baseUrl`, syncing stops with an error instead of guessing the endpoint.
 */

import { readFileSync, writeFileSync, copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { toPiOmpModelArray, type PiOmpModel } from './harness-models.js';
import { asRecord, isEmptyRecord, isNonEmptyString } from './config-shape.js';
import { logger } from '../logger.js';
import type { OpencodeConfigResult } from './opencode-config.js';

/** Default dsh patch layer path for the web profile. */
export function getDefaultDshConfigPath(): string {
  return join(homedir(), '.dsh', 'profiles', 'web', 'cordis.patch.yml');
}

const DSH_ROW_ID = 'llm-pi-ai';
const SAROS_PROVIDER_KEY = 'saros-proxy';
const DEFAULT_API = 'openai-completions';

/** Convert a pi/omp model entry into the dsh patch entry shape. */
export function toDshModel(model: PiOmpModel): Record<string, unknown> {
  const entry: Record<string, unknown> = {
    id: model.id,
    name: model.name,
    input: model.input,
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
  };
  if (model.thinking && model.thinking.efforts.length > 0) {
    const efforts: Record<string, string | null> = { off: null };
    for (const effort of model.thinking.efforts) {
      efforts[effort] = effort;
    }
    entry.reasoningEfforts = efforts;
  }
  if (model.cost) {
    entry.cost = model.cost;
  }
  return entry;
}

/**
 * Split leading comment lines from the raw YAML text so they can be
 * re-emitted after stringify (the yaml package drops comments).
 */
function splitLeadingComments(raw: string): { comments: string; body: string } {
  const lines = raw.split('\n');
  const comments: string[] = [];
  let i = 0;
  while (i < lines.length && (lines[i].trimStart().startsWith('#') || lines[i].trim() === '')) {
    comments.push(lines[i]);
    i++;
  }
  return { comments: comments.join('\n'), body: lines.slice(i).join('\n') };
}

/**
 * Read the patch layer once, mapping ENOENT to `undefined`. Rethrows every
 * other error so callers can report it; avoids the stat-then-read race.
 */
function readConfigText(configPath: string): string | undefined {
  try {
    return readFileSync(configPath, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    return undefined;
  }
}

/**
 * Snapshot the pre-sync file next to it. A file that vanished between the
 * read and the copy (ENOENT) means there is nothing to back up, not that
 * the sync must fail.
 */
function backupConfig(configPath: string): void {
  try {
    copyFileSync(configPath, configPath + '.backup');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

/** Find (or append) the llm-pi-ai row, returning it with its config object. */
function ensureRow(
  rows: unknown[],
  configPath: string,
): { row: Record<string, unknown>; created: boolean } {
  const found = rows.find((r) => asRecord(r)?.id === DSH_ROW_ID);
  const existing = asRecord(found);
  if (existing) {
    const config = asRecord(existing.config);
    if (existing.config !== undefined && !config) {
      throw new Error(`dsh patch ${DSH_ROW_ID} row in ${configPath} has a malformed config`);
    }
    if (!config) existing.config = {};
    return { row: existing, created: false };
  }
  const row: Record<string, unknown> = { id: DSH_ROW_ID, config: {} };
  rows.push(row);
  return { row, created: true };
}

/** Find, fill, or create the saros-proxy entry inside the llm-pi-ai row. */
function ensureProvider(
  row: Record<string, unknown>,
  port: number,
  configPath: string,
): { provider: Record<string, unknown>; created: boolean } {
  // ensureRow guarantees `config` is an object.
  const config = asRecord(row.config) ?? {};
  row.config = config;
  const rawProviders = config.providers;
  const providers = asRecord(rawProviders);
  if (rawProviders !== undefined && !providers) {
    throw new Error(`dsh patch ${DSH_ROW_ID} row in ${configPath} has malformed providers`);
  }
  const providerMap = providers ?? {};
  config.providers = providerMap;

  const rawProvider = providerMap[SAROS_PROVIDER_KEY];
  const provider = asRecord(rawProvider);
  if (rawProvider !== undefined && !provider) {
    throw new Error(`dsh patch ${SAROS_PROVIDER_KEY} provider in ${configPath} is malformed`);
  }

  const created = !provider || isEmptyRecord(provider);
  const target = provider ?? {};
  if (created) {
    if (!isNonEmptyString(target.baseUrl)) {
      target.baseUrl = `http://127.0.0.1:${port}/zen/go/v1`;
    }
    if (typeof target.api !== 'string') target.api = DEFAULT_API;
    if (typeof target.apiKey !== 'string') target.apiKey = 'not-used';
  } else if (!isNonEmptyString(target.baseUrl)) {
    throw new Error(`dsh provider ${SAROS_PROVIDER_KEY} in ${configPath} has no baseUrl`);
  }
  providerMap[SAROS_PROVIDER_KEY] = target;
  return { provider: target, created };
}

/**
 * Sync the saros-proxy provider model list into the dsh patch layer.
 *
 * @param modelsMap — Canonical model map (id → opencode-shaped entry)
 * @param port — Proxy port for a fresh provider's baseUrl
 * @param options.configPath — Explicit config path (for testing)
 * @returns Result with success status and path; `created` when the file was written anew
 */
export function syncModelsToDshConfig(
  modelsMap: Record<string, unknown>,
  port: number,
  options: { configPath?: string } = {},
): OpencodeConfigResult {
  const configPath = options.configPath ?? getDefaultDshConfigPath();

  try {
    const raw = readConfigText(configPath);
    const exists = raw !== undefined;
    const { comments, body } = raw === undefined
      ? { comments: '', body: '' }
      : splitLeadingComments(raw);

    let doc: unknown;
    try {
      doc = parseYaml(body);
    } catch {
      return { success: false, path: configPath, error: 'dsh patch contains invalid YAML' };
    }
    // An empty patch file is a valid fresh start; anything else must be the
    // top-level array dsh applies.
    const rows = doc === null || doc === undefined ? [] : doc;
    if (!Array.isArray(rows)) {
      return { success: false, path: configPath, error: 'dsh patch is not a top-level array' };
    }

    let rowCreated = false;
    let providerCreated = false;
    try {
      const ensuredRow = ensureRow(rows, configPath);
      rowCreated = ensuredRow.created;
      const ensuredProvider = ensureProvider(ensuredRow.row, port, configPath);
      providerCreated = ensuredProvider.created;
      // Replace ONLY the models key.
      ensuredProvider.provider.models = toPiOmpModelArray(modelsMap).map(toDshModel);
    } catch (err) {
      return {
        success: false,
        path: configPath,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    if (!exists) {
      mkdirSync(dirname(configPath), { recursive: true });
    } else {
      backupConfig(configPath);
    }
    const yaml = stringifyYaml(rows);
    writeFileSync(configPath, comments ? comments + '\n' + yaml : yaml, 'utf-8');

    if (!exists) {
      logger.info('dsh: created patch layer at %s', configPath);
    } else if (rowCreated || providerCreated) {
      logger.info('dsh: created %s patch row/provider in %s', DSH_ROW_ID, configPath);
    }
    return { success: true, path: configPath, created: !exists };
  } catch (err) {
    return {
      success: false,
      path: configPath,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
