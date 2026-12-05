/**
 * harness-probe.ts — per-harness end-to-end probe (issue #180).
 *
 * `saros-proxy probe` proves every ENABLED harness (harnesses.json) can
 * answer through the running proxy: its config exists, parses and points at
 * the proxy port, a real headless run gets an answer, and the models it
 * lists are the ones the proxy serves. The old capability probe
 * (liveness/reasoning/tools) moved to `probe-models` untouched.
 *
 * Design notes:
 * - A registry of HarnessProbe entries (one per harness) feeds runProbe();
 *   adding a harness means adding an entry, never touching the command.
 * - headless() only BUILDS argv — it never executes — and runProbe() takes
 *   exec/servedModels/healthCheck/selection injectably, so the unit suite
 *   needs neither installed binaries nor a network.
 * - inspect() is a static config read; the headless run proves what the
 *   harness resolves after patching. dsh's headless profile has an empty
 *   patch layer on real installs, so the probe injects the saros-proxy
 *   provider row through a generated --patch overlay.
 * - Cross-check exemption: `vendor/model@commandcode` ids route in chat
 *   (the proxy strips the suffix upstream) but /v1/models never lists them,
 *   so ids containing `@` are exempt from the served-models check.
 */

import { existsSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import chalk from 'chalk';
import {
  DEFAULT_PORT,
  HARNESS_PROBE_MODEL,
  HARNESS_PROBE_PROMPT,
  HARNESS_PROBE_TIMEOUT_MS,
} from '../constants.js';
import { resolveSarosStateDir } from '../config.js';
import { readHarnessSettings, type HarnessId } from './harness-sync.js';
import { getDefaultDshConfigPath } from './dsh-config.js';
import { getDefaultOmpConfigPath } from './omp-config.js';
import { getDefaultPiConfigPath } from './pi-config.js';
import {
  getDefaultOpencodeConfigPath,
  hasOpencodeEndpoint,
  stripJsoncComments,
} from './opencode-config.js';
import { asRecord, isNonEmptyString } from './config-shape.js';
import { bareModelName } from './harness-models.js';

// ---------------------------------------------------------------------------
// Public contract
// ---------------------------------------------------------------------------

/** Per-harness result of parse(stdout) — the claimable surface of a run. */
export interface ProbeOutcome {
  readonly ok: boolean;
  readonly detail?: string;
}

/** Static answer to "is the saros-proxy provider configured and on-proxy?". */
export interface HarnessInspect {
  readonly baseUrl: string | null;
  readonly models: string[];
  readonly problems: string[];
}

/** How to run one headless execution and what counts as success. */
export interface HeadlessSpec {
  readonly argv: string[];
  readonly timeoutMs: number;
  parse(stdout: string): ProbeOutcome;
}

/** One harness's probe entry. Adding a harness = adding an entry here. */
export interface HarnessProbe {
  readonly name: string;
  configPath(): string;
  inspect(): HarnessInspect;
  headless(model?: string): HeadlessSpec;
}

export interface HarnessExecResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly missingBinary: boolean;
}

export type HarnessExec = (argv: string[], timeoutMs: number) => Promise<HarnessExecResult>;

export interface RunProbeOptions {
  readonly registry?: Record<string, HarnessProbe>;
  /** Structural (not ProxyConfig) so tests and the CLI can pass just a port. */
  readonly config: { port: number };
  readonly selection?: readonly string[];
  readonly modelsOnly?: boolean;
  readonly modelOverride?: string;
  readonly exec?: HarnessExec;
  readonly servedModels?: () => Promise<string[] | null>;
  readonly healthCheck?: (port: number) => Promise<boolean>;
  readonly now?: () => number;
}

export interface HarnessProbeOptions {
  readonly port?: number;
  readonly configPaths?: Partial<Record<HarnessId, string>>;
  readonly stateDir?: string;
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Success when the harness produced any output; exit code carries detail. */
function defaultParse(stdout: string): ProbeOutcome {
  return stdout.trim().length > 0
    ? { ok: true }
    : { ok: false, detail: 'harness produced no output' };
}

function checkBaseUrl(baseUrl: string | null, port: number): string[] {
  if (baseUrl === null) return [];
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return [`baseUrl is not a valid URL: ${baseUrl}`];
  }
  const urlPort = Number(url.port || (url.protocol === 'https:' ? '443' : '80'));
  return urlPort === port
    ? []
    : [`baseUrl points at port ${urlPort}, proxy runs on ${port}`];
}

function readModelsFromMap(value: unknown): string[] {
  const record = asRecord(value);
  return record ? Object.keys(record) : [];
}

/** baseUrl wins over baseURL; models come from the `models` list. */
function providerFields(provider: Record<string, unknown>): { baseUrl: string | null; models: string[] } {
  const baseUrl = isNonEmptyString(provider.baseUrl) ? provider.baseUrl
    : isNonEmptyString(provider.baseURL) ? provider.baseURL
    : null;
  const models = Array.isArray(provider.models)
    ? provider.models
        .map((entry) => asRecord(entry)?.id)
        .filter((id): id is string => isNonEmptyString(id))
    : [];
  return { baseUrl, models };
}

function finishInspect(baseUrl: string | null, models: string[], port: number): HarnessInspect {
  const problems = checkBaseUrl(baseUrl, port);
  if (baseUrl === null) problems.unshift('saros-proxy provider has no baseUrl');
  if (models.length === 0) problems.push('saros-proxy provider lists no models');
  return { baseUrl, models, problems };
}

/** An entry that carries no baseUrl and no models is not "configured". */
function hasProviderShape(provider: Record<string, unknown> | undefined): provider is Record<string, unknown> {
  if (!provider) return false;
  return isNonEmptyString(provider.baseUrl) || isNonEmptyString(provider.baseURL) || provider.models !== undefined;
}

function formatProblems(problems: readonly string[]): string {
  return problems.length > 1
    ? `${problems[0]} (+${problems.length - 1} more)`
    : problems[0];
}

/**
 * Models the harness lists but the proxy does not serve. Ids containing
 * `@` carry a provider suffix: they route in chat (the proxy strips the
 * suffix upstream) but /v1/models never lists them — exempt by design.
 */
function findUnservedModels(configured: readonly string[], served: readonly string[]): string[] {
  const servedNames = new Set(served.map((id) => bareModelName(id)));
  return configured.filter((id) => !id.includes('@') && !servedNames.has(bareModelName(id)));
}

function formatUnserved(unserved: readonly string[]): string {
  const noun = unserved.length === 1 ? 'model' : 'models';
  const shown = unserved.slice(0, 3).join(', ');
  const more = unserved.length > 3 ? ` (+${unserved.length - 3} more)` : '';
  return `${unserved.length} ${noun} not served by proxy: ${shown}${more}`;
}

// ---------------------------------------------------------------------------
// inspect() — static config reads, never throw
// ---------------------------------------------------------------------------

function inspectPiOmp(
  path: string,
  port: number,
  format: 'JSON' | 'YAML',
  parse: (text: string) => unknown,
): HarnessInspect {
  if (!existsSync(path)) {
    return { baseUrl: null, models: [], problems: [`config file not found: ${path}`] };
  }
  let doc: unknown;
  try {
    doc = parse(readFileSync(path, 'utf-8'));
  } catch (err) {
    return { baseUrl: null, models: [], problems: [`config file is not valid ${format}: ${errorMessage(err)}`] };
  }
  const provider = asRecord(asRecord(asRecord(doc)?.providers)?.['saros-proxy']);
  if (!hasProviderShape(provider)) {
    return { baseUrl: null, models: [], problems: ['saros-proxy provider is not configured'] };
  }
  const { baseUrl, models } = providerFields(provider);
  return finishInspect(baseUrl, models, port);
}

function inspectOpencode(path: string, port: number): HarnessInspect {
  if (!existsSync(path)) {
    return { baseUrl: null, models: [], problems: [`config file not found: ${path}`] };
  }
  let doc: unknown;
  try {
    doc = JSON.parse(stripJsoncComments(readFileSync(path, 'utf-8')));
  } catch (err) {
    return { baseUrl: null, models: [], problems: [`config file is not valid JSONC: ${errorMessage(err)}`] };
  }
  const provider = asRecord(asRecord(asRecord(doc)?.provider)?.['saros-proxy']);
  if (!provider || !hasOpencodeEndpoint(provider)) {
    return { baseUrl: null, models: [], problems: ['saros-proxy provider is not configured (needs npm + options.baseURL)'] };
  }
  const options = asRecord(provider.options);
  const baseUrl = isNonEmptyString(options?.baseURL) ? options.baseURL : null;
  return finishInspect(baseUrl, readModelsFromMap(provider.models), port);
}

/** The saros-proxy provider record from the web patch layer, or null. */
function readDshProviderRecord(path: string): Record<string, unknown> | null {
  try {
    const doc = parseYaml(readFileSync(path, 'utf-8'));
    if (!Array.isArray(doc)) return null;
    const row = doc.map((entry) => asRecord(entry)).find((entry) => entry?.id === 'llm-pi-ai');
    const provider = asRecord(asRecord(asRecord(row?.config)?.providers)?.['saros-proxy']);
    return hasProviderShape(provider) ? provider : null;
  } catch {
    return null;
  }
}

function inspectDsh(path: string, port: number): HarnessInspect {
  if (!existsSync(path)) {
    return { baseUrl: null, models: [], problems: [`config file not found: ${path}`] };
  }
  let doc: unknown;
  try {
    doc = parseYaml(readFileSync(path, 'utf-8'));
  } catch (err) {
    return { baseUrl: null, models: [], problems: [`config file is not valid YAML: ${errorMessage(err)}`] };
  }
  if (!Array.isArray(doc)) {
    return { baseUrl: null, models: [], problems: ['patch layer is not a YAML array'] };
  }
  const row = doc.map((entry) => asRecord(entry)).find((entry) => entry?.id === 'llm-pi-ai');
  const provider = asRecord(asRecord(asRecord(row?.config)?.providers)?.['saros-proxy']);
  if (!hasProviderShape(provider)) {
    return {
      baseUrl: null,
      models: [],
      problems: [row ? 'llm-pi-ai row has no saros-proxy provider' : 'no llm-pi-ai entry in the patch layer'],
    };
  }
  const { baseUrl, models } = providerFields(provider);
  return finishInspect(baseUrl, models, port);
}

/**
 * The headless profile's patch layer is empty on real installs, so the
 * probe injects the provider row (copied from the web patch when readable)
 * plus the model override as a dsh --patch overlay. Never throws: an
 * unreadable web patch yields an overlay with just the model row.
 */
function buildDshOverlay(provider: Record<string, unknown> | null, model: string, stateDir: string): string {
  mkdirSync(stateDir, { recursive: true });
  const overlay: unknown[] = [];
  if (provider) {
    overlay.push({ id: 'llm-pi-ai', config: { providers: { 'saros-proxy': provider } } });
  }
  overlay.push({ id: 'agent-default-model', config: { provider: 'saros-proxy', model } });
  const path = join(stateDir, 'probe-dsh-overlay.yml');
  writeFileSync(path, stringifyYaml(overlay), 'utf-8');
  return path;
}

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

export function createHarnessProbes(options: HarnessProbeOptions = {}): Record<HarnessId, HarnessProbe> {
  const port = options.port ?? DEFAULT_PORT;
  const stateDir = options.stateDir ?? resolveSarosStateDir();
  const paths: Record<HarnessId, string> = {
    opencode: options.configPaths?.opencode ?? getDefaultOpencodeConfigPath(),
    pi: options.configPaths?.pi ?? getDefaultPiConfigPath(),
    omp: options.configPaths?.omp ?? getDefaultOmpConfigPath(),
    dsh: options.configPaths?.dsh ?? getDefaultDshConfigPath(),
  };

  const piOmpProbe = (
    name: HarnessId,
    binary: string,
    format: 'JSON' | 'YAML',
    parse: (text: string) => unknown,
  ): HarnessProbe => ({
    name,
    configPath: () => paths[name],
    inspect: () => inspectPiOmp(paths[name], port, format, parse),
    headless: (model) => ({
      argv: [
        binary, '-p', '--mode', 'json', '--no-session',
        '--model', `saros-proxy/${model ?? HARNESS_PROBE_MODEL}`,
        HARNESS_PROBE_PROMPT,
      ],
      timeoutMs: HARNESS_PROBE_TIMEOUT_MS,
      parse: defaultParse,
    }),
  });

  const opencodeProbe: HarnessProbe = {
    name: 'opencode',
    configPath: () => paths.opencode,
    inspect: () => inspectOpencode(paths.opencode, port),
    headless: (model) => ({
      argv: [
        'opencode', 'run', '--standalone', '--format', 'json',
        '--model', `saros-proxy/${model ?? HARNESS_PROBE_MODEL}`,
        HARNESS_PROBE_PROMPT,
      ],
      timeoutMs: HARNESS_PROBE_TIMEOUT_MS,
      parse: defaultParse,
    }),
  };

  const dshProbe: HarnessProbe = {
    name: 'dsh',
    configPath: () => paths.dsh,
    inspect: () => inspectDsh(paths.dsh, port),
    headless: (model) => {
      const overlayPath = buildDshOverlay(readDshProviderRecord(paths.dsh), model ?? HARNESS_PROBE_MODEL, stateDir);
      return {
        argv: ['dsh', '--profile', 'headless', '--json', '--patch', overlayPath, HARNESS_PROBE_PROMPT],
        timeoutMs: HARNESS_PROBE_TIMEOUT_MS,
        parse: defaultParse,
      };
    },
  };

  return {
    opencode: opencodeProbe,
    pi: piOmpProbe('pi', 'pi', 'JSON', JSON.parse),
    omp: piOmpProbe('omp', 'omp', 'YAML', parseYaml),
    dsh: dshProbe,
  };
}

/** Default registry (real paths, DEFAULT_PORT) — runProbe builds its own with the configured port. */
export const HARNESS_PROBES: Record<HarnessId, HarnessProbe> = createHarnessProbes();

// ---------------------------------------------------------------------------
// Production exec / network defaults
// ---------------------------------------------------------------------------

const spawnExec: HarnessExec = async (argv, timeoutMs) => {
  const [binary, ...args] = argv;
  const result = spawnSync(binary, args, {
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
    encoding: 'utf-8',
    windowsHide: true,
  });
  const timedOut = result.signal != null;
  if (timedOut && process.platform === 'win32' && typeof result.pid === 'number') {
    // Windows: killing the shell wrapper leaves the harness orphaned —
    // take down the whole tree (repo gotcha, see AGENTS.md).
    spawnSync('taskkill', ['/T', '/F', '/PID', String(result.pid)], { windowsHide: true });
  }
  const missingBinary = result.error != null && (result.error as NodeJS.ErrnoException).code === 'ENOENT';
  return {
    code: result.status,
    stdout: typeof result.stdout === 'string' ? result.stdout : '',
    stderr: typeof result.stderr === 'string' ? result.stderr : '',
    timedOut,
    missingBinary,
  };
};

async function defaultHealthCheck(port: number): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(5_000) });
    return res.ok;
  } catch {
    return false;
  }
}

function defaultServedModels(port: number): () => Promise<string[] | null> {
  return async () => {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/v1/models`, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) return null;
      const body = asRecord(await res.json());
      const data = Array.isArray(body?.data) ? body.data : [];
      return data
        .map((entry) => asRecord(entry)?.id)
        .filter((id): id is string => isNonEmptyString(id));
    } catch {
      return null;
    }
  };
}

// ---------------------------------------------------------------------------
// Per-harness attempt
// ---------------------------------------------------------------------------

interface ProbeAttempt {
  readonly ok: boolean;
  readonly reason?: string;
  readonly modelCount: number;
  readonly durationMs: number;
}

interface ProbeDeps {
  readonly modelOverride?: string;
  readonly exec: HarnessExec;
  readonly served: string[] | null;
  readonly now: () => number;
}

async function probeHarness(probe: HarnessProbe, deps: ProbeDeps): Promise<ProbeAttempt> {
  const startedAt = deps.now();
  const fail = (reason: string, modelCount: number): ProbeAttempt => ({
    ok: false,
    reason,
    modelCount,
    durationMs: deps.now() - startedAt,
  });

  const inspect = probe.inspect();
  if (inspect.problems.length > 0) {
    return fail(formatProblems(inspect.problems), inspect.models.length);
  }
  const model = deps.modelOverride ?? HARNESS_PROBE_MODEL;
  if (!inspect.models.includes(model)) {
    return fail(`model "${model}" is not listed in the harness config`, inspect.models.length);
  }

  const spec = probe.headless(model);
  const outcome = await deps.exec(spec.argv, spec.timeoutMs);
  const durationMs = deps.now() - startedAt;
  const finish = (ok: boolean, reason?: string): ProbeAttempt => ({ ok, reason, modelCount: inspect.models.length, durationMs });

  if (outcome.missingBinary) return finish(false, `binary not found: ${spec.argv[0]}`);
  if (outcome.timedOut) return finish(false, `timed out after ${Math.round(spec.timeoutMs / 1000)}s`);
  if (outcome.code !== 0) {
    const firstLine = outcome.stderr.split('\n').map((line) => line.trim()).find((line) => line.length > 0);
    return finish(false, firstLine === undefined ? `exited ${outcome.code}` : `exited ${outcome.code}: ${firstLine}`);
  }
  const parsed = spec.parse(outcome.stdout);
  if (!parsed.ok) return finish(false, parsed.detail ?? 'harness produced no output');

  if (deps.served !== null) {
    const unserved = findUnservedModels(inspect.models, deps.served);
    if (unserved.length > 0) return finish(false, formatUnserved(unserved));
  }
  return finish(true);
}

// ---------------------------------------------------------------------------
// Command entry point
// ---------------------------------------------------------------------------

export async function runProbe(options: RunProbeOptions): Promise<number> {
  const registry: Record<string, HarnessProbe> = options.registry ?? createHarnessProbes({ port: options.config.port });
  const selection = options.selection ?? readHarnessSettings();
  const modelsOnly = options.modelsOnly === true;
  const exec = options.exec ?? spawnExec;
  const servedModels = options.servedModels ?? defaultServedModels(options.config.port);
  const healthCheck = options.healthCheck ?? defaultHealthCheck;
  const now = options.now ?? Date.now;

  if (selection.length === 0) {
    console.log(chalk.dim('No harnesses enabled — nothing to probe. Run `saros-proxy configharness` to enable one.'));
    return 0;
  }

  console.log(chalk.cyan(`Probing harnesses${modelsOnly ? ' (config only)' : ''}: ${selection.join(', ')}`));

  if (!modelsOnly && !(await healthCheck(options.config.port))) {
    const reason = `proxy not reachable at http://127.0.0.1:${options.config.port}`;
    for (const id of selection) {
      console.log(chalk.red(`✗ ${id} · ${reason}`));
    }
    return 1;
  }

  let served: string[] | null = null;
  if (!modelsOnly) {
    served = await servedModels();
    if (served === null) {
      console.log(chalk.yellow('! could not read /v1/models — model cross-check skipped'));
    }
  }

  let failures = 0;
  for (const id of selection) {
    const probe = registry[id];
    if (!probe) {
      failures++;
      console.log(chalk.red(`✗ ${id} · no probe registered`));
      continue;
    }
    if (modelsOnly) {
      const inspect = probe.inspect();
      if (inspect.problems.length > 0) {
        failures++;
        console.log(chalk.red(`✗ ${probe.name} · ${formatProblems(inspect.problems)}`));
      } else {
        console.log(chalk.green(`✓ ${probe.name} · ${inspect.models.length} models`));
      }
      continue;
    }
    const attempt = await probeHarness(probe, {
      modelOverride: options.modelOverride,
      exec,
      served,
      now,
    });
    if (attempt.ok) {
      console.log(chalk.green(`✓ ${probe.name} · ${attempt.modelCount} models · ${attempt.durationMs} ms`));
    } else {
      failures++;
      console.log(chalk.red(`✗ ${probe.name} · ${attempt.reason ?? 'probe failed'}`));
    }
  }
  return failures === 0 ? 0 : 1;
}