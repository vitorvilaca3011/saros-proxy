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

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import chalk from 'chalk';
import {
  DEFAULT_PORT,
  HARNESS_PROBE_PROMPT,
  HARNESS_PROBE_TIMEOUT_MS,
} from '../constants.js';
import { resolveConfigPath, resolveSarosStateDir } from '../config.js';
import { getHarnessSettingsPath, readHarnessSettings, type HarnessId } from './harness-sync.js';
import { getDefaultDshConfigPath } from './dsh-config.js';
import { getDefaultOmpConfigPath } from './omp-config.js';
import { getDefaultPiConfigPath } from './pi-config.js';
import {
  getDefaultOpencodeConfigPath,
  hasOpencodeEndpoint,
  stripJsoncComments,
} from './opencode-config.js';
import { asRecord, isNonEmptyString } from './config-shape.js';
import { isValidPort } from '../validation.js';
import { bareModelName } from './harness-models.js';
import { redactErrorMessage, redactSecrets } from '../log-redact.js';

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
  /** Removes per-run artifacts (e.g. the dsh overlay); called after exec. */
  cleanup?(): void;
}

/** One harness's probe entry. Adding a harness = adding an entry here. */
export interface HarnessProbe {
  readonly name: string;
  configPath(): string;
  inspect(): HarnessInspect;
  /** The model is always chosen by the caller (`--model`/positional). */
  headless(model: string): HeadlessSpec;
}

export interface HarnessExecResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly missingBinary: boolean;
  /** Set when the child could not be started or was killed abnormally (EACCES, ENOBUFS…). */
  readonly spawnError?: string;
  /** Signal that terminated the child (SIGSEGV, SIGKILL…), when it died by one. */
  readonly signal?: string;
}

export type HarnessExec = (argv: string[], timeoutMs: number) => Promise<HarnessExecResult>;

export interface RunProbeOptions {
  readonly registry?: Record<string, HarnessProbe>;
  /** Structural (not ProxyConfig) so tests and the CLI can pass just a port. */
  readonly config: { port: number };
  readonly selection?: readonly string[];
  readonly modelsOnly?: boolean;
  /** `--list`: print the likely models and never run a harness. */
  readonly listOnly?: boolean;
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


/** Success when the harness produced any output; exit code carries detail. */
function defaultParse(stdout: string): ProbeOutcome {
  return stdout.trim().length > 0
    ? { ok: true }
    : { ok: false, detail: 'harness produced no output' };
}

/** `{env:VAR}` placeholders resolve like the harness itself resolves them. */
function resolveEnvPlaceholders(value: string): string {
  return value.replace(/\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name: string) => process.env[name] ?? '');
}

function checkBaseUrl(baseUrl: string | null, port: number): string[] {
  if (baseUrl === null) return [];
  const resolved = resolveEnvPlaceholders(baseUrl);
  let url: URL;
  try {
    url = new URL(resolved);
  } catch {
    return [`baseUrl is not a valid URL: ${resolved}`];
  }
  const urlPort = Number(url.port || (url.protocol === 'https:' ? '443' : '80'));
  return urlPort === port
    ? []
    : [`baseUrl points at port ${urlPort}, proxy runs on ${port}`];
}

/** Mutable parse state, rendered into ProbeArgs only at the end. */
interface ProbeParseState {
  model?: string;
  modelsOnly: boolean;
  listOnly: boolean;
  help: boolean;
  portValue?: number;
}

/** One argv entry's effect: an error, a consumed value, or neither. */
interface ArgStep {
  readonly error?: string;
  /** The following argv entry was consumed as this flag's value. */
  readonly consumeNext?: boolean;
}

/** Flags without a value. */
const BOOLEAN_FLAGS: Record<string, (state: ProbeParseState) => void> = {
  '--models': (state) => { state.modelsOnly = true; },
  '--list': (state) => { state.listOnly = true; },
  '--help': (state) => { state.help = true; },
  '-h': (state) => { state.help = true; },
};

/**
 * Flags that consume the next argv entry. A handler returns an error message
 * instead of mutating on invalid input, so a bad value never gets dropped.
 */
const VALUE_FLAGS: Record<string, (state: ProbeParseState, value: string) => string | undefined> = {
  '--model': (state, value) => {
    if (state.model !== undefined) return 'only one model may be given';
    state.model = value;
    return undefined;
  },
  '--port': (state, value) => {
    if (!isValidPort(value)) return 'flag --port requires a valid port';
    state.portValue = Number(value);
    return undefined;
  },
};

export interface ProbeArgs {
  readonly model?: string;
  readonly modelsOnly: boolean;
  readonly listOnly: boolean;
  readonly help: boolean;
  readonly error?: string;
  /** Explicit `--port` value, preferred over the configured port. */
  readonly portValue?: number;
}

/**
 * Applies one argv entry; `next` is only read by value flags. Only own keys
 * count as flags: inherited names (`toString`, `__proto__`, `valueOf`) are
 * valid positional model ids, never flags.
 */
function applyArg(state: ProbeParseState, arg: string, next: string | undefined): ArgStep {
  if (Object.hasOwn(BOOLEAN_FLAGS, arg)) {
    BOOLEAN_FLAGS[arg](state);
    return {};
  }
  if (arg.startsWith('--model=')) return applyInlineModel(state, arg);
  if (Object.hasOwn(VALUE_FLAGS, arg)) return applyValuedFlag(state, arg, VALUE_FLAGS[arg], next);
  return applyPositional(state, arg);
}

function applyInlineModel(state: ProbeParseState, arg: string): ArgStep {
  const value = arg.slice('--model='.length);
  if (value.length === 0) return { error: 'flag --model requires a value' };
  const error = VALUE_FLAGS['--model'](state, value);
  return error === undefined ? {} : { error };
}

function applyValuedFlag(
  state: ProbeParseState,
  arg: string,
  handler: (state: ProbeParseState, value: string) => string | undefined,
  next: string | undefined,
): ArgStep {
  if (next === undefined || next.startsWith('--')) return { error: `flag ${arg} requires a value` };
  const error = handler(state, next);
  return error === undefined ? { consumeNext: true } : { error };
}

function applyPositional(state: ProbeParseState, arg: string): ArgStep {
  if (arg.startsWith('--')) return { error: `unknown flag: ${arg}` };
  if (state.model !== undefined) return { error: 'only one model may be given' };
  state.model = arg;
  return {};
}

function parseFailure(state: ProbeParseState, error: string): ProbeArgs {
  return { modelsOnly: state.modelsOnly, listOnly: state.listOnly, help: state.help, error };
}

/**
 * Parse `probe` argv. Flag values are never mistaken for the model id
 * (`probe --port 3000` used to pin model "3000"), and unknown or invalid
 * values fail loudly instead of silently running against another port or
 * model. `--config` and `--host` are unknown on purpose: they were accepted
 * and ignored before.
 */
export function parseProbeArgs(args: readonly string[]): ProbeArgs {
  const state: ProbeParseState = { modelsOnly: false, listOnly: false, help: false };
  for (let i = 0; i < args.length; i++) {
    const step = applyArg(state, args[i], args[i + 1]);
    if (step.error !== undefined) return parseFailure(state, step.error);
    if (step.consumeNext === true) i++;
  }
  if (state.listOnly && (state.modelsOnly || state.model !== undefined)) {
    return parseFailure(state, 'flag --list cannot be combined with a model or --models');
  }
  return {
    modelsOnly: state.modelsOnly,
    listOnly: state.listOnly,
    help: state.help,
    ...(state.model !== undefined ? { model: state.model } : {}),
    ...(state.portValue !== undefined ? { portValue: state.portValue } : {}),
  };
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
 * Models the harness lists that the proxy can serve, in config order. Names
 * are compared by bare id (vendor prefix and case ignored), and an
 * `@provider` suffix counts as servable: it routes in chat (the proxy strips
 * the suffix upstream) though /v1/models never lists it.
 */
function servableModels(configured: readonly string[], served: readonly string[]): string[] {
  const servedNames = new Set(served.map((id) => bareModelName(id)));
  return configured.filter((id) => id.includes('@') || servedNames.has(bareModelName(id)));
}

/** Models the harness lists but the proxy does not serve. */
function findUnservedModels(configured: readonly string[], served: readonly string[]): string[] {
  const servable = new Set(servableModels(configured, served));
  return configured.filter((id) => !servable.has(id));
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
    return { baseUrl: null, models: [], problems: [`config file is not valid ${format}: ${redactErrorMessage(err)}`] };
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
    return { baseUrl: null, models: [], problems: [`config file is not valid JSONC: ${redactErrorMessage(err)}`] };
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
    return { baseUrl: null, models: [], problems: [`config file is not valid YAML: ${redactErrorMessage(err)}`] };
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
 * plus the model override as a dsh --patch overlay.
 *
 * The overlay is per-run and short-lived: a fresh 0700 directory under the
 * state dir, routing-only provider fields (credentials are never copied),
 * the file at 0600, and removal after the run (see HeadlessSpec.cleanup).
 * A fixed name would race concurrent probes and leave credentials behind.
 */
function buildDshOverlay(provider: Record<string, unknown> | null, model: string, stateDir: string): string {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(stateDir, 'probe-dsh-'));
  try {
    const overlay: unknown[] = [];
    if (provider) {
      const routing: Record<string, unknown> = {};
      for (const key of ['api', 'baseUrl', 'baseURL', 'models', 'compat', 'displayName']) {
        if (provider[key] !== undefined) routing[key] = provider[key];
      }
      overlay.push({ id: 'llm-pi-ai', config: { providers: { 'saros-proxy': routing } } });
    }
    overlay.push({ id: 'agent-default-model', config: { provider: 'saros-proxy', model } });
    const path = join(dir, 'overlay.yml');
    writeFileSync(path, stringifyYaml(overlay), { encoding: 'utf-8', mode: 0o600 });
    return path;
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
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
        '--model', `saros-proxy/${model}`,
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
        '--model', `saros-proxy/${model}`,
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
      const overlayPath = buildDshOverlay(readDshProviderRecord(paths.dsh), model, stateDir);
      return {
        argv: ['dsh', '--profile', 'headless', '--json', '--patch', overlayPath, HARNESS_PROBE_PROMPT],
        timeoutMs: HARNESS_PROBE_TIMEOUT_MS,
        parse: defaultParse,
        cleanup: () => {
          rmSync(dirname(overlayPath), { recursive: true, force: true });
        },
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
    // SIGTERM is ignorable; SIGKILL guarantees the deadline is enforced.
    killSignal: 'SIGKILL',
    maxBuffer: 16 * 1024 * 1024,
    encoding: 'utf-8',
    windowsHide: true,
  });
  const errorCode = result.error != null ? (result.error as NodeJS.ErrnoException).code : undefined;
  // A timeout is ETIMEDOUT, never "any signal": SIGSEGV, OOM SIGKILL and a
  // maxBuffer SIGTERM all carry a signal too. A child that exits 0 while a
  // descendant holds stdout still reports ETIMEDOUT (status 0) here.
  const timedOut = errorCode === 'ETIMEDOUT';
  if (timedOut && process.platform === 'win32' && typeof result.pid === 'number') {
    // Windows: killing the shell wrapper leaves the harness orphaned —
    // take down the whole tree (repo gotcha, see AGENTS.md). POSIX has no
    // synchronous tree-kill; a grandchild can outlive the timeout there.
    spawnSync('taskkill', ['/T', '/F', '/PID', String(result.pid)], { windowsHide: true });
  }
  const missingBinary = errorCode === 'ENOENT';
  const spawnError = errorCode !== undefined && !timedOut && !missingBinary ? errorCode : undefined;
  return {
    code: result.status,
    stdout: typeof result.stdout === 'string' ? result.stdout : '',
    stderr: typeof result.stderr === 'string' ? result.stderr : '',
    timedOut,
    missingBinary,
    ...(spawnError !== undefined ? { spawnError } : {}),
    ...(result.signal != null ? { signal: result.signal } : {}),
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
      // A 200 with a malformed data field means "could not read the list",
      // not "serves nothing": warn and skip the cross-check instead of
      // failing every configured model.
      if (!Array.isArray(body?.data)) return null;
      return body.data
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
  /** Always resolved by runProbe: the probe never picks a model on its own. */
  readonly model: string;
  readonly exec: HarnessExec;
  readonly served: string[] | null;
  readonly now: () => number;
}

/**
 * Map a finished exec to a failure reason, or undefined when it succeeded.
 * Timeout, spawn errors and signal deaths are distinct: a SIGSEGV crash or
 * a maxBuffer overflow used to be reported as "timed out".
 */
function mapExecFailure(spec: HeadlessSpec, outcome: HarnessExecResult): string | undefined {
  if (outcome.missingBinary) return `binary not found: ${spec.argv[0]}`;
  if (outcome.timedOut) return `timed out after ${Math.round(spec.timeoutMs / 1000)}s`;
  if (outcome.spawnError !== undefined) {
    return outcome.spawnError === 'ENOBUFS'
      ? 'output exceeded the 16 MB buffer limit'
      : `could not run ${spec.argv[0]}: ${outcome.spawnError}`;
  }
  if (outcome.code === null) {
    return outcome.signal !== undefined
      ? `killed by signal ${outcome.signal}`
      : `could not run ${spec.argv[0]}: no exit status`;
  }
  if (outcome.code !== 0) {
    const firstLine = outcome.stderr.split('\n').map((line) => line.trim()).find((line) => line.length > 0);
    return firstLine === undefined
      ? `exited ${outcome.code}`
      : `exited ${outcome.code}: ${redactSecrets(firstLine)}`;
  }
  return undefined;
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
  if (!inspect.models.includes(deps.model)) {
    return fail(`model "${deps.model}" is not listed in the harness config`, inspect.models.length);
  }

  let spec: HeadlessSpec;
  try {
    spec = probe.headless(deps.model);
  } catch (err) {
    // e.g. a dsh overlay that cannot be written (read-only state dir,
    // ENOSPC): a named failure, never a stack trace aborting the run.
    return fail(redactErrorMessage(err), inspect.models.length);
  }
  let outcome: HarnessExecResult;
  try {
    outcome = await deps.exec(spec.argv, spec.timeoutMs);
  } catch (err) {
    return fail(redactErrorMessage(err), inspect.models.length);
  } finally {
    try {
      spec.cleanup?.();
    } catch {
      // Best-effort removal: the overlay is secret-free and 0600.
    }
  }
  const durationMs = deps.now() - startedAt;
  const finish = (ok: boolean, reason?: string): ProbeAttempt => ({ ok, reason, modelCount: inspect.models.length, durationMs });

  const failure = mapExecFailure(spec, outcome);
  if (failure !== undefined) return finish(false, failure);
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

/**
 * Raw harnesses.json read for the probe: a corrupt file or an unknown id is
 * an error, never an empty list (an empty list would exit 0 and read as a
 * proven install). A missing file keeps the legacy opencode default; an
 * explicit empty array stays a deliberate opt-out. Duplicates are dropped.
 */
export function readProbeSelection(path: string = getHarnessSettingsPath()): { ids: HarnessId[]; error?: string } {
  if (!existsSync(path)) return { ids: readHarnessSettings() };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf-8'));
  } catch (err) {
    return { ids: [], error: `harnesses.json is not valid JSON (${redactErrorMessage(err)}): ${path}` };
  }
  const harnesses = asRecord(raw)?.harnesses;
  if (!Array.isArray(harnesses)) return { ids: [], error: `harnesses.json has no harnesses array: ${path}` };
  const valid: HarnessId[] = [];
  const unknown: string[] = [];
  for (const entry of harnesses) {
    if (entry === 'opencode' || entry === 'pi' || entry === 'omp' || entry === 'dsh') {
      if (!valid.includes(entry)) valid.push(entry);
    } else {
      unknown.push(String(entry));
    }
  }
  if (unknown.length > 0) {
    return { ids: [], error: `unknown harness id(s) in ${path}: ${unknown.join(', ')}` };
  }
  return { ids: valid };
}

/**
 * Port from config.yaml without key/secret validation: loadConfig() throws
 * on missing keys or a missing passphrase even when the YAML is readable,
 * and the probe does not need API keys at all.
 */
export function readConfigPort(path: string = resolveConfigPath()): number | undefined {
  try {
    const doc = asRecord(parseYaml(readFileSync(path, 'utf-8')));
    const port = doc?.port;
    return isValidPort(port) ? Number(port) : undefined;
  } catch {
    return undefined;
  }
}

/** `--models`: static config inspection only, zero requests. */
function reportConfigOnly(registry: Record<string, HarnessProbe>, selection: readonly string[]): number {
  console.log(chalk.cyan(`Probing harnesses (config only): ${selection.join(', ')}`));
  let failures = 0;
  for (const id of selection) {
    const probe = registry[id];
    if (!probe) {
      failures++;
      console.log(chalk.red(`✗ ${id} · no probe registered`));
      continue;
    }
    const inspect = probe.inspect();
    if (inspect.problems.length > 0) {
      failures++;
      console.log(chalk.red(`✗ ${probe.name} · ${formatProblems(inspect.problems)}`));
    } else {
      console.log(chalk.green(`✓ ${probe.name} · ${inspect.models.length} models`));
    }
  }
  return failures === 0 ? 0 : 1;
}

/**
 * Listing mode: the models each harness could be proved with — its config
 * models intersected with /v1/models. Runs nothing, so it never prints a
 * green check: a check means "a real headless run came back through the
 * proxy". When /v1/models is unreadable it shows the config models instead.
 */
function reportLikelyModels(
  registry: Record<string, HarnessProbe>,
  selection: readonly string[],
  served: readonly string[] | null,
): void {
  console.log(chalk.cyan(`Likely models per harness: ${selection.join(', ')}`));
  if (served === null) {
    console.log(chalk.yellow('! could not read /v1/models — model cross-check skipped'));
  }
  for (const id of selection) {
    const probe = registry[id];
    if (!probe) {
      console.log(chalk.red(`✗ ${id} · no probe registered`));
      continue;
    }
    const inspect = probe.inspect();
    if (inspect.problems.length > 0) {
      console.log(chalk.red(`✗ ${probe.name} · ${formatProblems(inspect.problems)}`));
      continue;
    }
    if (served === null) {
      console.log(`${probe.name} · config models: ${inspect.models.join(', ')}`);
      continue;
    }
    const likely = servableModels(inspect.models, served);
    console.log(likely.length > 0
      ? `${probe.name} · likely models: ${likely.join(', ')}`
      : chalk.yellow(`${probe.name} · no model served by the proxy is listed in its config: ${inspect.models.join(', ')}`));
  }
}

interface PinnedProbeRun {
  readonly registry: Record<string, HarnessProbe>;
  readonly selection: readonly string[];
  readonly model: string;
  readonly port: number;
  readonly exec: HarnessExec;
  readonly servedModels: () => Promise<string[] | null>;
  readonly healthCheck: (port: number) => Promise<boolean>;
  readonly now: () => number;
}

/** `--model <id>` / positional: the end-to-end run for a pinned model. */
async function runPinnedProbes(run: PinnedProbeRun): Promise<number> {
  console.log(chalk.cyan(`Probing harnesses: ${run.selection.join(', ')}`));
  if (!(await run.healthCheck(run.port))) {
    const reason = `proxy not reachable at http://127.0.0.1:${run.port}`;
    for (const id of run.selection) {
      console.log(chalk.red(`✗ ${id} · ${reason}`));
    }
    return 1;
  }
  const served = await run.servedModels();
  if (served === null) {
    console.log(chalk.yellow('! could not read /v1/models — model cross-check skipped'));
  }
  let failures = 0;
  for (const id of run.selection) {
    const probe = run.registry[id];
    if (!probe) {
      failures++;
      console.log(chalk.red(`✗ ${id} · no probe registered`));
      continue;
    }
    const attempt = await probeHarness(probe, { model: run.model, exec: run.exec, served, now: run.now });
    if (attempt.ok) {
      console.log(chalk.green(`✓ ${probe.name} · ${attempt.modelCount} models · ${attempt.durationMs} ms`));
    } else {
      failures++;
      console.log(chalk.red(`✗ ${probe.name} · ${attempt.reason ?? 'probe failed'}`));
    }
  }
  return failures === 0 ? 0 : 1;
}

export async function runProbe(options: RunProbeOptions): Promise<number> {
  const registry: Record<string, HarnessProbe> = options.registry ?? createHarnessProbes({ port: options.config.port });
  let selection: readonly string[];
  if (options.selection !== undefined) {
    selection = options.selection;
  } else {
    const resolved = readProbeSelection();
    if (resolved.error !== undefined) {
      console.error(chalk.red(`✗ ${resolved.error}`));
      return 1;
    }
    selection = resolved.ids;
  }

  if (selection.length === 0) {
    console.log(chalk.dim('No harnesses enabled — nothing to probe. Run `saros-proxy configharness` to enable one.'));
    return 0;
  }

  if (options.modelsOnly === true) {
    return reportConfigOnly(registry, selection);
  }

  const servedModels = options.servedModels ?? defaultServedModels(options.config.port);
  const listOnly = options.listOnly === true;
  if (listOnly || options.modelOverride === undefined) {
    reportLikelyModels(registry, selection, await servedModels());
    if (listOnly) return 0;
    console.log(chalk.cyan('Pick one and run: saros-proxy probe --model <id>'));
    return 1;
  }

  return runPinnedProbes({
    registry,
    selection,
    model: options.modelOverride,
    port: options.config.port,
    exec: options.exec ?? spawnExec,
    servedModels,
    healthCheck: options.healthCheck ?? defaultHealthCheck,
    now: options.now ?? Date.now,
  });
}
