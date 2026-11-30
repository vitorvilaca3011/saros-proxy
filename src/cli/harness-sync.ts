/**
 * harness-sync.ts — Harness selection setting + multi-harness sync orchestrator.
 *
 * Which harnesses saros-proxy syncs is opt-in via harnesses.json in the
 * OS-native saros state directory (managed with the `configharness` CLI
 * command). syncModelsInAllHarnesses() reads that setting and dispatches to
 * the per-harness sync functions — it never runs a harness the user did not
 * enable.
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync, copyFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { resolveSarosStateDir, type ProxyConfig } from '../config.js';
import { syncModelsToOpencodeConfig, type OpencodeConfigResult } from './opencode-config.js';
import { syncOpencodeModelsWithUpstream } from '../models-sync.js';
import { syncModelsToPiConfig } from './pi-config.js';
import { syncModelsToOmpConfig } from './omp-config.js';
import { syncModelsToDshConfig } from './dsh-config.js';
import { buildCanonicalModels } from './harness-models.js';
import { logger } from '../logger.js';

export type HarnessId = 'opencode' | 'pi' | 'omp' | 'dsh';

export interface HarnessSyncResult {
  harness: HarnessId;
  result: OpencodeConfigResult;
}

const VALID_HARNESS_IDS: readonly HarnessId[] = ['opencode', 'pi', 'omp', 'dsh'];

/** Path to the harness-selection setting: <saros state dir>/harnesses.json */
export function getHarnessSettingsPath(): string {
  return join(resolveSarosStateDir(), 'harnesses.json');
}

/**
 * Pre-upgrade location: every version before the state-dir fix wrote here,
 * regardless of platform or XDG_CONFIG_HOME. It is only a migration source.
 */
function getLegacyHarnessSettingsPath(): string {
  return join(homedir(), '.config', 'saros', 'harnesses.json');
}

/**
 * Copy a pre-upgrade selection into the OS-native state dir once.
 *
 * Without this an upgrade would silently fall back to the implicit opencode
 * default, dropping pi/omp/dsh from the boot sync with no log line. The source
 * file is kept (a selection is user data; copying is safe and reversible).
 */
function migrateLegacyHarnessSettings(): void {
  const target = getHarnessSettingsPath();
  if (existsSync(target)) return;

  const legacy = getLegacyHarnessSettingsPath();
  if (resolve(legacy) === resolve(target) || !existsSync(legacy)) return;

  try {
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(legacy, target);
    logger.warn(
      'Harness selection migrated from the legacy path %s to %s; the legacy file was kept.',
      legacy,
      target,
    );
  } catch (err) {
    logger.warn(
      'Could not migrate the legacy harness selection from %s to %s: %s',
      legacy,
      target,
      err instanceof Error ? err.message : String(err),
    );
  }
}

/**
 * Read enabled harness ids.
 *
 * A MISSING settings file defaults to `['opencode']` — the legacy behavior
 * where opencode was always synced — so existing installs keep auto-sync
 * without re-running setup. An existing file is authoritative: an explicit
 * empty list (`{"harnesses":[]}`) opts out of everything; an invalid file
 * yields `[]` (no sync) rather than guessing.
 */
export function readHarnessSettings(): HarnessId[] {
  migrateLegacyHarnessSettings();
  const path = getHarnessSettingsPath();
  if (!existsSync(path)) return ['opencode'];
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as { harnesses?: unknown };
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.harnesses)) return [];
    return parsed.harnesses.filter((id): id is HarnessId =>
      VALID_HARNESS_IDS.includes(id as HarnessId),
    );
  } catch {
    return [];
  }
}

/** Write the enabled harness ids (replaces any previous selection). */
export function writeHarnessSettings(ids: HarnessId[]): void {
  const path = getHarnessSettingsPath();
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, JSON.stringify({ harnesses: ids }, null, 2), 'utf-8');
}

const HARNESS_ALIASES: Record<string, HarnessId> = {
  omp: 'omp',
  ohmypi: 'omp',
  pi: 'pi',
  oc: 'opencode',
  opencode: 'opencode',
  dsh: 'dsh',
  deepseek: 'dsh',
};

export interface HarnessCommandArgs {
  add: HarnessId[];
  remove: HarnessId[];
  clear: boolean;
  errors: string[];
}

/**
 * Parse `configharness` CLI args into an add/remove/clear operation.
 *
 * Harness names before `--remove` are added to the selection, names after it
 * are removed; `--clear` alone empties the selection. Unknown names land in
 * `errors` (the caller reports them and exits non-zero).
 */
export function parseHarnessCommandArgs(args: string[]): HarnessCommandArgs {
  const add: HarnessId[] = [];
  const remove: HarnessId[] = [];
  const errors: string[] = [];
  let clear = false;
  let removing = false;
  for (const arg of args) {
    if (arg === '--clear') {
      clear = true;
      continue;
    }
    if (arg === '--remove') {
      removing = true;
      continue;
    }
    const mapped = HARNESS_ALIASES[arg.toLowerCase()];
    if (!mapped) {
      errors.push(arg);
      continue;
    }
    const target = removing ? remove : add;
    if (!target.includes(mapped)) target.push(mapped);
  }
  return { add, remove, clear, errors };
}

/**
 * Apply an add/remove/clear operation to the harness selection.
 *
 * Additive by design: names are merged into the current selection, so
 * `configharness omp` followed by `configharness pi` enables both.
 *
 * An add starts from the EXPLICIT selection only. On a fresh install the
 * effective default (`['opencode']`, kept for legacy syncs) is not part of
 * `configharness pi`: the result is `['pi']`, never `['opencode', 'pi']`.
 * Remove/clear keep the previous semantics, where the implicit default is
 * part of the selection and can be removed.
 *
 * @returns the resulting selection after the write.
 */
export function updateHarnessSettings(op: Omit<HarnessCommandArgs, 'errors'>): HarnessId[] {
  if (op.clear) {
    writeHarnessSettings([]);
    return [];
  }
  migrateLegacyHarnessSettings();
  const settingsExist = existsSync(getHarnessSettingsPath());
  const base = op.add.length > 0 && !settingsExist ? [] : readHarnessSettings();
  const next = base.filter((id) => !op.remove.includes(id));
  for (const id of op.add) {
    if (!next.includes(id)) next.push(id);
  }
  const unchanged = next.length === base.length && next.every((id, i) => id === base[i]);
  if (unchanged) return next;
  writeHarnessSettings(next);
  return next;
}

export interface HarnessConfigureResult {
  harness: HarnessId;
  result: OpencodeConfigResult;
}

/**
 * Write the provider + model stub for each harness the user just enabled.
 *
 * `configharness <h>` is not a toggle: enabling a harness configures it with
 * the bundled model catalog, so the harness is usable before the next
 * `sync-models` run. Errors are per harness so the caller can exit 1 naming
 * each one that could not be configured.
 */
export async function configureHarnesses(
  harnesses: HarnessId[],
  port: number,
): Promise<HarnessConfigureResult[]> {
  if (harnesses.length === 0) return [];

  const needsModels = harnesses.some((harness) => harness !== 'opencode');
  const modelsMap = needsModels ? await buildCanonicalModels() : {};
  const writers: Record<HarnessId, () => OpencodeConfigResult> = {
    opencode: () => syncModelsToOpencodeConfig({ port }),
    pi: () => syncModelsToPiConfig(modelsMap, port),
    omp: () => syncModelsToOmpConfig(modelsMap, port),
    dsh: () => syncModelsToDshConfig(modelsMap, port),
  };

  const results: HarnessConfigureResult[] = [];
  for (const harness of harnesses) {
    const result = writers[harness]();
    if (result.success) {
      logger.info('%s configured at %s', harness, result.path ?? '(unknown)');
    } else {
      logger.warn('%s: %s', harness, result.error);
    }
    results.push({ harness, result });
  }
  return results;
}

/**
 * Sync models to every enabled harness (opt-in via the settings file).
 *
 * @param config — Proxy config; required for the live (upstream) opencode
 *   sync. When undefined, harnesses fall back to the bundled model list.
 * @returns One result per enabled harness, in the order opencode, pi, omp.
 */
export async function syncModelsInAllHarnesses(
  config?: ProxyConfig,
): Promise<HarnessSyncResult[]> {
  const enabled = readHarnessSettings();
  if (enabled.length === 0) return [];

  const results: HarnessSyncResult[] = [];

  if (enabled.includes('opencode')) {
    if (!config) {
      results.push({ harness: 'opencode', result: syncModelsToOpencodeConfig() });
    } else {
      results.push({ harness: 'opencode', result: await syncOpencodeModelsWithUpstream(config) });
    }
  }

  if (
    enabled.includes('pi') ||
    enabled.includes('omp') ||
    enabled.includes('dsh')
  ) {
    const modelsMap = await buildCanonicalModels(config);
    const port = config?.port ?? 3000;

    if (enabled.includes('pi')) {
      results.push({ harness: 'pi', result: syncModelsToPiConfig(modelsMap, port) });
    }
    if (enabled.includes('omp')) {
      results.push({ harness: 'omp', result: syncModelsToOmpConfig(modelsMap, port) });
    }
    if (enabled.includes('dsh')) {
      results.push({ harness: 'dsh', result: syncModelsToDshConfig(modelsMap, port) });
    }
  }

  return results;
}
