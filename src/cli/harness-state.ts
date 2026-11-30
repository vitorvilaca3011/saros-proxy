/**
 * harness-state.ts — Read-only inspection of each harness's config file.
 *
 * The overview reports what is actually on disk instead of echoing the
 * selection: a harness can be enabled with no config file, or with a file
 * whose saros-proxy provider is missing/incomplete. The predicates mirror
 * the writers' "configured" contract (baseUrl for pi/omp/dsh, npm +
 * options.baseURL for opencode).
 */

import { existsSync, readFileSync } from 'node:fs';
import { parse as parseYaml } from 'yaml';
import { getDefaultPiConfigPath } from './pi-config.js';
import { getDefaultOmpConfigPath } from './omp-config.js';
import { getDefaultDshConfigPath } from './dsh-config.js';
import {
  getDefaultOpencodeConfigPath,
  hasOpencodeEndpoint,
  stripJsoncComments,
} from './opencode-config.js';
import { asRecord, isNonEmptyString } from './config-shape.js';
import type { HarnessId } from './harness-sync.js';

export type HarnessConfigState = 'configured' | 'enabled, not configured' | 'missing config';

export interface HarnessConfigStatus {
  harness: HarnessId;
  path: string;
  state: HarnessConfigState;
}

/** Config file the harness reads for the saros-proxy provider. */
export function getHarnessConfigPath(harness: HarnessId): string {
  switch (harness) {
    case 'opencode': return getDefaultOpencodeConfigPath();
    case 'pi': return getDefaultPiConfigPath();
    case 'omp': return getDefaultOmpConfigPath();
    case 'dsh': return getDefaultDshConfigPath();
  }
}

/** pi/omp share the `providers.saros-proxy.baseUrl` contract. */
function isPiOmpConfigured(raw: string, parse: (text: string) => unknown): boolean {
  const config = asRecord(parse(raw));
  const providers = asRecord(config?.providers);
  const provider = asRecord(providers?.['saros-proxy']);
  return isNonEmptyString(provider?.baseUrl);
}

/** dsh keeps the provider inside the `llm-pi-ai` row of a top-level array. */
function isDshConfigured(raw: string): boolean {
  const doc: unknown = parseYaml(raw);
  if (!Array.isArray(doc)) return false;
  const row = doc.map((entry) => asRecord(entry)).find((entry) => entry?.id === 'llm-pi-ai');
  const config = asRecord(row?.config);
  const providers = asRecord(config?.providers);
  const provider = asRecord(providers?.['saros-proxy']);
  return isNonEmptyString(provider?.baseUrl);
}

/** opencode needs both the AI SDK package and the endpoint URL. */
function isOpencodeConfigured(raw: string): boolean {
  const config = asRecord(JSON.parse(stripJsoncComments(raw)));
  const provider = asRecord(config?.provider);
  const saros = asRecord(provider?.['saros-proxy']);
  return saros ? hasOpencodeEndpoint(saros) : false;
}

function isConfigured(harness: HarnessId, raw: string): boolean {
  switch (harness) {
    case 'opencode': return isOpencodeConfigured(raw);
    case 'pi': return isPiOmpConfigured(raw, (text) => JSON.parse(text));
    case 'omp': return isPiOmpConfigured(raw, parseYaml);
    case 'dsh': return isDshConfigured(raw);
  }
}

/** Inspect one harness config file; unreadable/invalid files count as not configured. */
export function readHarnessConfigStatus(harness: HarnessId): HarnessConfigStatus {
  const path = getHarnessConfigPath(harness);
  if (!existsSync(path)) return { harness, path, state: 'missing config' };
  try {
    const raw = readFileSync(path, 'utf-8');
    return {
      harness,
      path,
      state: isConfigured(harness, raw) ? 'configured' : 'enabled, not configured',
    };
  } catch {
    return { harness, path, state: 'enabled, not configured' };
  }
}

/** Inspect every enabled harness, preserving the selection order. */
export function readHarnessConfigStatuses(harnesses: HarnessId[]): HarnessConfigStatus[] {
  return harnesses.map((harness) => readHarnessConfigStatus(harness));
}
