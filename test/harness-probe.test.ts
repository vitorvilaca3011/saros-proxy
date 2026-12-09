/**
 * harness-probe.test.ts — Unit tests for the per-harness end-to-end probe
 * (issue #180): every enabled harness must be proven against the running
 * proxy, not just the opencode config.
 *
 * Fixtures live in tmp dirs and are injected through createHarnessProbes'
 * configPaths/stateDir overrides — the same seam the config writers use.
 * No test executes a real binary, touches the network, or reads the real
 * home directory.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { Mock } from 'vitest';
import {
  writeFileSync,
  mkdtempSync,
  rmSync,
  readFileSync,
  existsSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parse as parseYaml } from 'yaml';
import {
  createHarnessProbes,
  HARNESS_PROBES,
  parseProbeArgs,
  readConfigPort,
  readProbeSelection,
  runProbe,
  type HarnessProbe,
  type HarnessInspect,
  type HarnessExecResult,
  type RunProbeOptions,
} from '../src/cli/harness-probe.js';
import {
  HARNESS_PROBE_TIMEOUT_MS,
  HARNESS_PROBE_PROMPT,
} from '../src/constants.js';
import type { HarnessId } from '../src/cli/harness-sync.js';

const PORT = 3000;
// Fixtures, never a real catalog id: a models:refresh must not break this suite.
const MODEL_A = 'fake-model-a';
const MODEL_B = 'fake-model-b';

type ExecMock = Mock<(argv: string[], timeoutMs: number) => Promise<HarnessExecResult>>;
type ServedModelsMock = Mock<() => Promise<string[] | null>>;
type HealthCheckMock = Mock<(port: number) => Promise<boolean>>;

let tmpRoot: string;
let configPaths: Record<HarnessId, string>;
let stateDir: string;

function makeProbes(): Record<HarnessId, HarnessProbe> {
  return createHarnessProbes({ port: PORT, configPaths, stateDir });
}

/** Write a pi/omp-style fixture: providers.saros-proxy.{baseUrl, models[]}. */
function writePiOmpFixture(
  path: string,
  opts: {
    baseUrl?: string | null;
    models?: { id: string }[] | null;
    withOtherProvider?: boolean;
  } = {},
): void {
  const provider: Record<string, unknown> = {};
  if (opts.baseUrl !== null && opts.baseUrl !== undefined) provider.baseUrl = opts.baseUrl;
  if (opts.models !== null && opts.models !== undefined) provider.models = opts.models;
  const doc: Record<string, unknown> = { providers: { 'saros-proxy': provider } };
  if (opts.withOtherProvider) {
    (doc.providers as Record<string, unknown>).llamacpp = {
      baseUrl: 'http://127.0.0.1:8084/v1',
      models: [{ id: 'local-only' }],
    };
  }
  writeFileSync(path, JSON.stringify(doc, null, 2), 'utf-8');
}

function okExec(result?: Partial<HarnessExecResult>): ExecMock {
  return vi.fn(
    async (_argv: string[], _timeoutMs: number): Promise<HarnessExecResult> => ({
      code: 0,
      stdout: 'ok\n',
      stderr: '',
      timedOut: false,
      missingBinary: false,
      ...result,
    }),
  );
}

function fakeProbe(overrides: {
  name?: string;
  inspect?: () => HarnessInspect;
  headless?: HarnessProbe['headless'];
} = {}): HarnessProbe {
  return {
    name: overrides.name ?? 'fake',
    configPath: () => join(tmpRoot, 'fake-config.json'),
    inspect: overrides.inspect ?? (() => ({
      baseUrl: `http://127.0.0.1:${PORT}/zen/go/v1`,
      models: ['fake-model-a', 'fake-model-b'],
      problems: [],
    })),
    headless: overrides.headless ?? ((model: string) => ({
      argv: ['fakebin', '--model', `saros-proxy/${model}`, HARNESS_PROBE_PROMPT],
      timeoutMs: HARNESS_PROBE_TIMEOUT_MS,
      parse: (stdout: string) =>
        stdout.trim().length > 0
          ? { ok: true }
          : { ok: false, detail: 'harness produced no output' },
    })),
  };
}

interface RunHarness {
  exitCode: number;
  output: string;
  exec: ExecMock;
  servedModels: ServedModelsMock;
  healthCheck: HealthCheckMock;
}

async function runProbeWith(
  options: Partial<RunProbeOptions> & { registry: Record<string, HarnessProbe>; selection: string[] },
): Promise<RunHarness> {
  const exec = options.exec ?? okExec();
  const servedModels = options.servedModels ?? vi.fn(async (): Promise<string[] | null> => [MODEL_A, MODEL_B]);
  const healthCheck = options.healthCheck ?? vi.fn(async (_port: number): Promise<boolean> => true);
  let clock = 0;
  const exitCode = await runProbe({
    config: { port: PORT },
    // Most tests exercise a pinned run; a listing test opts out by passing
    // `modelOverride: undefined`, which wins over this default (spread order).
    modelOverride: MODEL_A,
    now: () => (clock += 500),
    exec,
    servedModels,
    healthCheck,
    ...options,
  });
  return {
    exitCode,
    output: vi.mocked(console.log).mock.calls.map((call) => call.join(' ')).join('\n'),
    exec,
    servedModels,
    healthCheck,
  };
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  tmpRoot = mkdtempSync(join(tmpdir(), 'harness-probe-'));
  configPaths = {
    omp: join(tmpRoot, 'models.yml'),
    pi: join(tmpRoot, 'models.json'),
    opencode: join(tmpRoot, 'opencode.jsonc'),
    dsh: join(tmpRoot, 'cordis.patch.yml'),
  };
  stateDir = join(tmpRoot, 'state');
});

afterEach(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Registry shape
// ---------------------------------------------------------------------------

describe('createHarnessProbes / HARNESS_PROBES', () => {
  it('registers a probe for every harness id', () => {
    for (const id of ['opencode', 'pi', 'omp', 'dsh'] as const) {
      const probe = HARNESS_PROBES[id];
      expect(probe, id).toBeDefined();
      expect(probe.name).toBe(id);
      expect(typeof probe.configPath).toBe('function');
      expect(typeof probe.inspect).toBe('function');
      expect(typeof probe.headless).toBe('function');
    }
  });

  it('createHarnessProbes honors injected config paths', () => {
    const probes = makeProbes();
    expect(probes.omp.configPath()).toBe(configPaths.omp);
    expect(probes.dsh.configPath()).toBe(configPaths.dsh);
    expect(probes.pi.configPath()).toBe(configPaths.pi);
    expect(probes.opencode.configPath()).toBe(configPaths.opencode);
  });
});

// ---------------------------------------------------------------------------
// inspect() — static config reading, never throws
// ---------------------------------------------------------------------------

describe('inspect() — omp', () => {
  it('reads baseUrl and saros model ids, ignoring other providers', () => {
    writePiOmpFixture(configPaths.omp, {
      baseUrl: `http://127.0.0.1:${PORT}/zen/go/v1`,
      models: [{ id: 'fake-model-a' }, { id: 'vendor/fake-model-c@commandcode' }],
      withOtherProvider: true,
    });
    const result = makeProbes().omp.inspect();
    expect(result.baseUrl).toBe(`http://127.0.0.1:${PORT}/zen/go/v1`);
    expect(result.models).toEqual(['fake-model-a', 'vendor/fake-model-c@commandcode']);
    expect(result.problems).toEqual([]);
  });

  it('names a missing config file', () => {
    const result = makeProbes().omp.inspect();
    expect(result.baseUrl).toBeNull();
    expect(result.models).toEqual([]);
    expect(result.problems[0]).toMatch(/not found/i);
    expect(result.problems[0]).toContain(configPaths.omp);
  });

  it('names an unparsable file', () => {
    writeFileSync(configPaths.omp, 'providers: [oops: oops', 'utf-8');
    const result = makeProbes().omp.inspect();
    expect(result.problems.length).toBeGreaterThan(0);
    expect(result.problems[0]).toMatch(/YAML|pars|invalid/i);
  });

  it('names a config without the saros-proxy provider', () => {
    writePiOmpFixture(configPaths.omp, { baseUrl: null, models: null });
    const result = makeProbes().omp.inspect();
    expect(result.problems[0]).toMatch(/not configured/i);
  });

  it('names a provider without baseUrl', () => {
    writePiOmpFixture(configPaths.omp, { baseUrl: null, models: [{ id: 'm1' }] });
    const result = makeProbes().omp.inspect();
    expect(result.problems[0]).toMatch(/baseUrl|endpoint/i);
  });

  it('names a baseUrl pointing at the wrong port', () => {
    writePiOmpFixture(configPaths.omp, {
      baseUrl: 'http://127.0.0.1:3001/zen/go/v1',
      models: [{ id: 'm1' }],
    });
    const result = makeProbes().omp.inspect();
    expect(result.problems[0]).toMatch(/port/i);
    expect(result.problems[0]).toContain('3001');
    expect(result.problems[0]).toContain(String(PORT));
  });

  it('names an unparseable baseUrl', () => {
    writePiOmpFixture(configPaths.omp, { baseUrl: 'not a url', models: [{ id: 'm1' }] });
    const result = makeProbes().omp.inspect();
    expect(result.problems[0]).toMatch(/URL|valid/i);
  });

  it('names an empty model list', () => {
    writePiOmpFixture(configPaths.omp, {
      baseUrl: `http://127.0.0.1:${PORT}/v1`,
      models: [],
    });
    const result = makeProbes().omp.inspect();
    expect(result.problems[0]).toMatch(/no models/i);
  });
});

describe('inspect() — pi', () => {
  it('reads the JSON provider shape', () => {
    writePiOmpFixture(configPaths.pi, {
      baseUrl: `http://127.0.0.1:${PORT}/zen/go/v1`,
      models: [{ id: 'fake-model-b' }],
    });
    const result = makeProbes().pi.inspect();
    expect(result.baseUrl).toBe(`http://127.0.0.1:${PORT}/zen/go/v1`);
    expect(result.models).toEqual(['fake-model-b']);
    expect(result.problems).toEqual([]);
  });

  it('names a config whose saros-proxy provider is absent', () => {
    writeFileSync(configPaths.pi, JSON.stringify({ providers: { llamacpp: {} } }), 'utf-8');
    const result = makeProbes().pi.inspect();
    expect(result.problems[0]).toMatch(/not configured/i);
  });

  it('names an invalid JSON file', () => {
    writeFileSync(configPaths.pi, '{not json', 'utf-8');
    const result = makeProbes().pi.inspect();
    expect(result.problems[0]).toMatch(/JSON|pars|invalid/i);
  });
});

describe('inspect() — opencode', () => {
  const withComment = (body: Record<string, unknown>): string =>
    `// leading comment\n${JSON.stringify(body, null, 2)}`;

  it('reads options.baseURL and model map keys, tolerating JSONC comments', () => {
    writeFileSync(configPaths.opencode, withComment({
      provider: {
        'saros-proxy': {
          npm: '@ai-sdk/openai-compatible',
          options: { baseURL: `http://127.0.0.1:${PORT}/zen/go/v1` },
          models: { 'fake-model-a': {}, 'fake-model-b': {} },
        },
      },
    }), 'utf-8');
    const result = makeProbes().opencode.inspect();
    expect(result.baseUrl).toBe(`http://127.0.0.1:${PORT}/zen/go/v1`);
    expect(result.models).toEqual(['fake-model-a', 'fake-model-b']);
    expect(result.problems).toEqual([]);
  });

  it('names a provider without the npm + baseURL endpoint', () => {
    writeFileSync(configPaths.opencode, withComment({
      provider: {
        'saros-proxy': {
          options: { baseURL: `http://127.0.0.1:${PORT}/v1` },
          models: { m1: {} },
        },
      },
    }), 'utf-8');
    const result = makeProbes().opencode.inspect();
    expect(result.problems[0]).toMatch(/endpoint|npm|configured/i);
  });

  it('names the wrong port in options.baseURL', () => {
    writeFileSync(configPaths.opencode, withComment({
      provider: {
        'saros-proxy': {
          npm: '@ai-sdk/openai-compatible',
          options: { baseURL: 'http://127.0.0.1:3001/v1' },
          models: { m1: {} },
        },
      },
    }), 'utf-8');
    const result = makeProbes().opencode.inspect();
    expect(result.problems[0]).toMatch(/port/i);
  });

  it('names a missing opencode config file', () => {
    const result = makeProbes().opencode.inspect();
    expect(result.problems[0]).toMatch(/not found/i);
    expect(result.problems[0]).toContain(configPaths.opencode);
  });

  it('names a malformed JSONC opencode config', () => {
    writeFileSync(configPaths.opencode, '// comment\n{ provider: [broken', 'utf-8');
    const result = makeProbes().opencode.inspect();
    expect(result.problems[0]).toMatch(/not valid JSONC/i);
  });

  it('names an opencode provider whose models field is not a map', () => {
    writeFileSync(configPaths.opencode, JSON.stringify({
      provider: {
        'saros-proxy': {
          npm: '@ai-sdk/openai-compatible',
          options: { baseURL: 'http://127.0.0.1:3000/v1' },
          models: 'not-a-map',
        },
      },
    }), 'utf-8');
    const result = makeProbes().opencode.inspect();
    expect(result.problems).toContain('saros-proxy provider lists no models');
  });
});

describe('inspect() — dsh', () => {
  it('reads the llm-pi-ai row of the patch layer', () => {
    writeFileSync(configPaths.dsh, [
      '- id: llm-pi-ai',
      '  config:',
      '    providers:',
      '      saros-proxy:',
      '        api: openai-completions',
      `        baseURL: http://127.0.0.1:${PORT}/zen/go/v1`,
      `        baseUrl: http://127.0.0.1:${PORT}/zen/go/v1`,
      '        models:',
      '          - id: fake-model-a',
      '          - id: fake-model-b',
      '- id: agent-default-model',
      '  config:',
      '    provider: saros-proxy',
      '    model: fake-model-a',
      '',
    ].join('\n'), 'utf-8');
    const result = makeProbes().dsh.inspect();
    expect(result.baseUrl).toBe(`http://127.0.0.1:${PORT}/zen/go/v1`);
    expect(result.models).toEqual(['fake-model-a', 'fake-model-b']);
    expect(result.problems).toEqual([]);
  });

  it('names a patch layer without the llm-pi-ai row', () => {
    writeFileSync(configPaths.dsh, '- id: something-else\n  config: {}\n', 'utf-8');
    const result = makeProbes().dsh.inspect();
    expect(result.problems[0]).toMatch(/llm-pi-ai/i);
  });

  it('names a malformed patch file', () => {
    writeFileSync(configPaths.dsh, '- id: [broken\n', 'utf-8');
    const result = makeProbes().dsh.inspect();
    expect(result.problems.length).toBeGreaterThan(0);
  });

  it('names a missing patch file', () => {
    const result = makeProbes().dsh.inspect();
    expect(result.problems[0]).toMatch(/not found/i);
  });

  it('names a patch layer that is not a YAML array', () => {
    writeFileSync(configPaths.dsh, 'version: 1\nsome: mapping\n', 'utf-8');
    const result = makeProbes().dsh.inspect();
    expect(result.problems[0]).toMatch(/not a YAML array/i);
  });

  it('names a patch row whose saros-proxy provider has no shape', () => {
    writeFileSync(configPaths.dsh, [
      '- id: llm-pi-ai',
      '  config:',
      '    providers:',
      '      saros-proxy: {}',
      '',
    ].join('\n'), 'utf-8');
    const result = makeProbes().dsh.inspect();
    expect(result.problems[0]).toMatch(/llm-pi-ai row has no saros-proxy provider/);
  });

  it('accepts the baseURL alias and defaults a portless URL to 80/443', () => {
    writeFileSync(configPaths.dsh, [
      '- id: llm-pi-ai',
      '  config:',
      '    providers:',
      '      saros-proxy:',
      '        baseURL: http://127.0.0.1/zen/go/v1',
      '        models: not-a-list',
      '',
    ].join('\n'), 'utf-8');
    const http = makeProbes().dsh.inspect();
    expect(http.problems[0]).toMatch(/port 80, proxy runs on 3000/);
    expect(http.problems).toContain('saros-proxy provider lists no models');

    writeFileSync(configPaths.dsh, [
      '- id: llm-pi-ai',
      '  config:',
      '    providers:',
      '      saros-proxy:',
      '        baseURL: https://127.0.0.1/zen/go/v1',
      '        models: not-a-list',
      '',
    ].join('\n'), 'utf-8');
    const https = makeProbes().dsh.inspect();
    expect(https.problems[0]).toMatch(/port 443, proxy runs on 3000/);
  });
});

// ---------------------------------------------------------------------------
// headless() — argv construction only, never executed
// ---------------------------------------------------------------------------

describe('headless() — argv contract', () => {
  it('omp runs non-interactively in JSON mode against saros-proxy/<model>', () => {
    const spec = makeProbes().omp.headless(MODEL_A);
    expect(spec.argv).toEqual([
      'omp', '-p', '--mode', 'json', '--no-session',
      '--model', `saros-proxy/${MODEL_A}`,
      HARNESS_PROBE_PROMPT,
    ]);
    expect(spec.timeoutMs).toBe(HARNESS_PROBE_TIMEOUT_MS);
  });

  it('pi runs non-interactively in JSON mode against saros-proxy/<model>', () => {
    const spec = makeProbes().pi.headless(MODEL_B);
    expect(spec.argv).toEqual([
      'pi', '-p', '--mode', 'json', '--no-session',
      '--model', `saros-proxy/${MODEL_B}`,
      HARNESS_PROBE_PROMPT,
    ]);
  });

  it('opencode runs standalone with JSON output against saros-proxy/<model>', () => {
    const spec = makeProbes().opencode.headless(MODEL_A);
    expect(spec.argv).toEqual([
      'opencode', 'run', '--standalone', '--format', 'json',
      '--model', `saros-proxy/${MODEL_A}`,
      HARNESS_PROBE_PROMPT,
    ]);
  });

  it('dsh uses the headless profile plus a generated patch overlay', () => {
    writeFileSync(configPaths.dsh, [
      '- id: llm-pi-ai',
      '  config:',
      '    providers:',
      '      saros-proxy:',
      '        api: openai-completions',
      `        baseUrl: http://127.0.0.1:${PORT}/zen/go/v1`,
      '        models:',
      '          - id: fake-model-a',
      '          - id: fake-model-b',
      '',
    ].join('\n'), 'utf-8');
    const spec = makeProbes().dsh.headless(MODEL_A);
    expect(spec.argv[0]).toBe('dsh');
    expect(spec.argv).toContain('--profile');
    expect(spec.argv).toContain('headless');
    expect(spec.argv).toContain('--json');
    expect(spec.argv).toContain('--patch');
    expect(spec.argv[spec.argv.length - 1]).toBe(HARNESS_PROBE_PROMPT);

    const patchPath = spec.argv[spec.argv.indexOf('--patch') + 1];
    expect(existsSync(patchPath)).toBe(true);
    const overlay = parseYaml(readFileSync(patchPath, 'utf-8')) as {
      id?: string; config?: { providers?: Record<string, { models?: { id: string }[] }>; model?: string; provider?: string };
    }[];
    const llmRow = overlay.find((entry) => entry.id === 'llm-pi-ai');
    const saros = llmRow?.config?.providers?.['saros-proxy'];
    expect(saros?.models?.map((m) => m.id)).toEqual(['fake-model-a', 'fake-model-b']);
    const modelRow = overlay.find((entry) => entry.id === 'agent-default-model');
    expect(modelRow?.config?.provider).toBe('saros-proxy');
    expect(modelRow?.config?.model).toBe(MODEL_A);
  });

  it('dsh overlay carries the model override into agent-default-model', () => {
    const spec = makeProbes().dsh.headless(MODEL_B);
    const patchPath = spec.argv[spec.argv.indexOf('--patch') + 1];
    const overlay = parseYaml(readFileSync(patchPath, 'utf-8')) as {
      id?: string; config?: { model?: string };
    }[];
    const modelRow = overlay.find((entry) => entry.id === 'agent-default-model');
    expect(modelRow?.config?.model).toBe(MODEL_B);
  });

  it('dsh headless never throws when the web patch is unreadable', () => {
    const spec = makeProbes().dsh.headless(MODEL_A);
    expect(spec.argv[0]).toBe('dsh');
    const patchPath = spec.argv[spec.argv.indexOf('--patch') + 1];
    expect(existsSync(patchPath)).toBe(true);
  });

  it('parse() claims success only on non-empty stdout', () => {
    const spec = makeProbes().omp.headless(MODEL_A);
    expect(spec.parse('ok').ok).toBe(true);
    const empty = spec.parse('   \n');
    expect(empty.ok).toBe(false);
    expect(empty.detail).toBeTruthy();
  });

  it('dsh overlay keeps only the model row when the web patch is not an array', () => {
    writeFileSync(configPaths.dsh, 'version: 1\nsome: mapping\n', 'utf-8');
    const spec = makeProbes().dsh.headless(MODEL_A);
    const patchPath = spec.argv[spec.argv.indexOf('--patch') + 1];
    expect(existsSync(patchPath)).toBe(true);
    const overlay = parseYaml(readFileSync(patchPath, 'utf-8')) as {
      id?: string; config?: { provider?: string };
    }[];
    expect(overlay.some((entry) => entry.id === 'llm-pi-ai')).toBe(false);
    const modelRow = overlay.find((entry) => entry.id === 'agent-default-model');
    expect(modelRow?.config?.provider).toBe('saros-proxy');
  });

  it('dsh overlay drops a saros-proxy provider record that has no shape', () => {
    writeFileSync(configPaths.dsh, [
      '- id: llm-pi-ai',
      '  config:',
      '    providers:',
      '      saros-proxy: {}',
      '',
    ].join('\n'), 'utf-8');
    const spec = makeProbes().dsh.headless(MODEL_A);
    const patchPath = spec.argv[spec.argv.indexOf('--patch') + 1];
    const overlay = parseYaml(readFileSync(patchPath, 'utf-8')) as { id?: string }[];
    expect(overlay.some((entry) => entry.id === 'llm-pi-ai')).toBe(false);
    expect(overlay.some((entry) => entry.id === 'agent-default-model')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// runProbe() — fake harness end to end (issue #180 done criterion)
// ---------------------------------------------------------------------------

describe('runProbe() — fake harness end to end', () => {
  it('proves a fifth fake harness registered only in the test, without touching index.ts', async () => {
    const result = await runProbeWith({
      registry: { fake: fakeProbe() },
      selection: ['fake'],
    });
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain('Probing harnesses: fake');
    expect(result.output).toMatch(/✓ fake · 2 models · 500 ms/);
    expect(result.exec).toHaveBeenCalledTimes(1);
    const [argv, timeoutMs] = result.exec.mock.calls[0];
    expect(argv[0]).toBe('fakebin');
    expect(timeoutMs).toBe(HARNESS_PROBE_TIMEOUT_MS);
    expect(result.healthCheck).toHaveBeenCalledTimes(1);
    expect(result.servedModels).toHaveBeenCalledTimes(1);
  });

  it('regression: selection [omp] with no opencode config does not fail with "No models found"', async () => {
    writePiOmpFixture(configPaths.omp, {
      baseUrl: `http://127.0.0.1:${PORT}/zen/go/v1`,
      models: [{ id: 'fake-model-a' }, { id: 'vendor/fake-model-c@commandcode' }],
    });
    // No opencode fixture on purpose: the old probe read only that file.
    const result = await runProbeWith({
      registry: makeProbes(),
      selection: ['omp'],
      servedModels: vi.fn(async (): Promise<string[] | null> => ['fake-model-a']),
    });
    expect(result.exitCode).toBe(0);
    expect(result.output).toMatch(/✓ omp · 2 models/);
    expect(result.output).not.toMatch(/No models found/i);
  });

  it('names inspect problems and skips the headless run', async () => {
    const result = await runProbeWith({
      registry: { fake: fakeProbe({ inspect: () => ({ baseUrl: null, models: [], problems: ['saros-proxy provider is not configured'] }) }) },
      selection: ['fake'],
    });
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('✗ fake · saros-proxy provider is not configured');
    expect(result.exec).not.toHaveBeenCalled();
  });

  it('appends a count when a harness reports several problems', async () => {
    const result = await runProbeWith({
      registry: { fake: fakeProbe({ inspect: () => ({ baseUrl: null, models: [], problems: ['first problem', 'second problem', 'third problem'] }) }) },
      selection: ['fake'],
    });
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('✗ fake · first problem (+2 more)');
  });

  it('exits 0 with a message when nothing is enabled', async () => {
    const result = await runProbeWith({ registry: {}, selection: [] });
    expect(result.exitCode).toBe(0);
    expect(result.output).toMatch(/No harnesses enabled/i);
    expect(result.exec).not.toHaveBeenCalled();
    expect(result.healthCheck).not.toHaveBeenCalled();
  });

  it('falls back to the default registry and clock when none is injected', async () => {
    const exitCode = await runProbe({ config: { port: PORT }, selection: [] });
    expect(exitCode).toBe(0);
    expect(vi.mocked(console.log).mock.calls.map((call) => call.join(' ')).join('\n'))
      .toMatch(/No harnesses enabled/i);
  });

  it('names a selection entry without a registered probe', async () => {
    const result = await runProbeWith({ registry: {}, selection: ['ghost'] });
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('✗ ghost · no probe registered');
  });
});

// ---------------------------------------------------------------------------
// runProbe() — proxy reachability and network guards
// ---------------------------------------------------------------------------

describe('runProbe() — proxy guards', () => {
  it('fails every harness when the proxy is not running, without touching the binaries', async () => {
    const result = await runProbeWith({
      registry: { fake: fakeProbe() },
      selection: ['fake'],
      healthCheck: vi.fn(async (_port: number): Promise<boolean> => false),
    });
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain(`✗ fake · proxy not reachable at http://127.0.0.1:${PORT}`);
    expect(result.exec).not.toHaveBeenCalled();
    expect(result.servedModels).not.toHaveBeenCalled();
  });

  it('skips the cross-check with a warning when /v1/models cannot be read', async () => {
    const result = await runProbeWith({
      registry: { fake: fakeProbe() },
      selection: ['fake'],
      servedModels: vi.fn(async (): Promise<string[] | null> => null),
    });
    expect(result.exitCode).toBe(0);
    expect(result.output).toMatch(/cross-check skipped/i);
    expect(result.output).toMatch(/✓ fake · 2 models/);
  });
});

// ---------------------------------------------------------------------------
// runProbe() — --models mode is purely local
// ---------------------------------------------------------------------------

describe('runProbe() — --models mode', () => {
  it('makes zero network calls and prints no timings', async () => {
    const result = await runProbeWith({
      registry: { fake: fakeProbe() },
      selection: ['fake'],
      modelsOnly: true,
    });
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain('Probing harnesses (config only): fake');
    expect(result.output).toMatch(/✓ fake · 2 models/);
    expect(result.output).not.toMatch(/ ms/);
    expect(result.healthCheck).not.toHaveBeenCalled();
    expect(result.servedModels).not.toHaveBeenCalled();
    expect(result.exec).not.toHaveBeenCalled();
  });

  it('still reports inspect problems', async () => {
    const result = await runProbeWith({
      registry: { fake: fakeProbe({ inspect: () => ({ baseUrl: null, models: [], problems: ['config file not found: /x'] }) }) },
      selection: ['fake'],
      modelsOnly: true,
    });
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('✗ fake · config file not found: /x');
  });

  it('names a selection entry without a registered probe', async () => {
    const result = await runProbeWith({ registry: {}, selection: ['ghost'], modelsOnly: true });
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('✗ ghost · no probe registered');
  });
});

// ---------------------------------------------------------------------------
// runProbe() — default model discovery (no --model)
// ---------------------------------------------------------------------------

describe('runProbe() — model discovery', () => {
  it('lists the likely models and exits 1 without running a harness', async () => {
    const result = await runProbeWith({
      registry: { fake: fakeProbe() },
      selection: ['fake'],
      modelOverride: undefined,
    });
    expect(result.exitCode).toBe(1);
    expect(result.output).toMatch(/fake · likely models: fake-model-a, fake-model-b/);
    expect(result.output).toContain('saros-proxy probe --model <id>');
    expect(result.output).not.toContain('✓');
    expect(result.exec).not.toHaveBeenCalled();
    expect(result.healthCheck).not.toHaveBeenCalled();
    expect(result.servedModels).toHaveBeenCalledTimes(1);
  });

  it('--list prints the same list, exits 0 and only reads /v1/models', async () => {
    const result = await runProbeWith({
      registry: { fake: fakeProbe() },
      selection: ['fake'],
      modelOverride: undefined,
      listOnly: true,
    });
    expect(result.exitCode).toBe(0);
    expect(result.output).toMatch(/fake · likely models: fake-model-a, fake-model-b/);
    expect(result.output).not.toContain('✓');
    expect(result.exec).not.toHaveBeenCalled();
    expect(result.healthCheck).not.toHaveBeenCalled();
    expect(result.servedModels).toHaveBeenCalledTimes(1);
  });

  it('names a harness whose config shares no model with /v1/models', async () => {
    const result = await runProbeWith({
      registry: { fake: fakeProbe({ inspect: () => ({ baseUrl: null, models: ['config-only-model'], problems: [] }) }) },
      selection: ['fake'],
      modelOverride: undefined,
      servedModels: vi.fn(async (): Promise<string[] | null> => [MODEL_A]),
    });
    expect(result.exitCode).toBe(1);
    expect(result.output).toMatch(/fake · no model served by the proxy is listed in its config/i);
    expect(result.output).toContain('config-only-model');
    expect(result.exec).not.toHaveBeenCalled();
  });

  it('lists the config models when /v1/models is unreadable', async () => {
    const result = await runProbeWith({
      registry: { fake: fakeProbe() },
      selection: ['fake'],
      modelOverride: undefined,
      servedModels: vi.fn(async (): Promise<string[] | null> => null),
    });
    expect(result.exitCode).toBe(1);
    expect(result.output).toMatch(/fake · config models: fake-model-a, fake-model-b/);
    expect(result.output).toMatch(/cross-check skipped/i);
    expect(result.exec).not.toHaveBeenCalled();
  });

  it('still names inspect problems and unknown harnesses while listing', async () => {
    const result = await runProbeWith({
      registry: {
        fake: fakeProbe({ inspect: () => ({ baseUrl: null, models: [], problems: ['provider is not configured'] }) }),
        healthy: fakeProbe({ name: 'healthy', inspect: () => ({ baseUrl: null, models: [MODEL_A], problems: [] }) }),
      },
      selection: ['fake', 'healthy', 'ghost'],
      modelOverride: undefined,
      listOnly: true,
    });
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain('✗ fake · provider is not configured');
    expect(result.output).toContain('healthy · likely models: fake-model-a');
    expect(result.output).toContain('✗ ghost · no probe registered');
    expect(result.output).not.toContain('✓');
    expect(result.exec).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// runProbe() — headless failure mapping
// ---------------------------------------------------------------------------

describe('runProbe() — headless failures', () => {
  it('names a non-zero exit with the first stderr line', async () => {
    const result = await runProbeWith({
      registry: { fake: fakeProbe() },
      selection: ['fake'],
      exec: okExec({ code: 1, stdout: '', stderr: 'dsh: boot: something broke\nmore detail' }),
    });
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('✗ fake · exited 1: dsh: boot: something broke');
    expect(result.output).not.toContain('more detail');
  });

  it('names a non-zero exit without stderr detail', async () => {
    const result = await runProbeWith({
      registry: { fake: fakeProbe() },
      selection: ['fake'],
      exec: okExec({ code: 1, stdout: '', stderr: '' }),
    });
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('✗ fake · exited 1');
  });

  it('maps a missing binary to a named failure', async () => {
    const result = await runProbeWith({
      registry: { fake: fakeProbe() },
      selection: ['fake'],
      exec: okExec({ code: null, stdout: '', stderr: 'spawn fakebin ENOENT', missingBinary: true }),
    });
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('✗ fake · binary not found: fakebin');
  });

  it('maps a timeout to a named failure', async () => {
    const result = await runProbeWith({
      registry: { fake: fakeProbe() },
      selection: ['fake'],
      exec: okExec({ code: null, stdout: '', stderr: '', timedOut: true }),
    });
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain(`✗ fake · timed out after ${HARNESS_PROBE_TIMEOUT_MS / 1000}s`);
  });

  it('maps an empty successful run to a named failure', async () => {
    const result = await runProbeWith({
      registry: { fake: fakeProbe() },
      selection: ['fake'],
      exec: okExec({ code: 0, stdout: '' }),
    });
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('✗ fake · harness produced no output');
  });

  it('names a parse failure that carries no detail', async () => {
    const result = await runProbeWith({
      registry: {
        fake: fakeProbe({
          headless: () => ({ argv: ['fakebin'], timeoutMs: 1_000, parse: () => ({ ok: false }) }),
        }),
      },
      selection: ['fake'],
      exec: okExec({ code: 0, stdout: 'anything', stderr: '' }),
    });
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('✗ fake · harness produced no output');
  });
});

// ---------------------------------------------------------------------------
// runProbe() — model cross-check against /v1/models
// ---------------------------------------------------------------------------

describe('runProbe() — model cross-check', () => {
  it('fails when a listed model is not served by the proxy', async () => {
    const result = await runProbeWith({
      registry: { fake: fakeProbe({ inspect: () => ({ baseUrl: `http://127.0.0.1:${PORT}/v1`, models: ['fake-model-a', 'm2'], problems: [] }) }) },
      selection: ['fake'],
      servedModels: vi.fn(async (): Promise<string[] | null> => ['fake-model-a']),
    });
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('✗ fake · 1 model not served by proxy: m2');
  });

  it('exempts @commandcode-suffixed ids (routed in chat, never listed)', async () => {
    const result = await runProbeWith({
      registry: { fake: fakeProbe({ inspect: () => ({ baseUrl: `http://127.0.0.1:${PORT}/v1`, models: ['fake-model-a', 'x/y@commandcode'], problems: [] }) }) },
      selection: ['fake'],
      servedModels: vi.fn(async (): Promise<string[] | null> => ['fake-model-a']),
    });
    expect(result.exitCode).toBe(0);
    expect(result.output).toMatch(/✓ fake · 2 models/);
  });

  it('normalizes vendor prefixes and case on both sides', async () => {
    const result = await runProbeWith({
      registry: { fake: fakeProbe({ inspect: () => ({ baseUrl: `http://127.0.0.1:${PORT}/v1`, models: ['vendor/Fake-Model-A'], problems: [] }) }) },
      selection: ['fake'],
      modelOverride: 'vendor/Fake-Model-A',
      servedModels: vi.fn(async (): Promise<string[] | null> => ['fake-model-a']),
    });
    expect(result.exitCode).toBe(0);
  });

  it('truncates a long unserved list to the first three names', async () => {
    const result = await runProbeWith({
      registry: { fake: fakeProbe({ inspect: () => ({ baseUrl: `http://127.0.0.1:${PORT}/v1`, models: ['a', 'b', 'c', 'd', 'e'], problems: [] }) }) },
      selection: ['fake'],
      modelOverride: 'a',
      servedModels: vi.fn(async (): Promise<string[] | null> => []),
    });
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('✗ fake · 5 models not served by proxy: a, b, c (+2 more)');
  });
});

// ---------------------------------------------------------------------------
// runProbe() — model override
// ---------------------------------------------------------------------------

describe('runProbe() — model override', () => {
  it('fails with a named reason when the override is not in the harness config', async () => {
    const result = await runProbeWith({
      registry: { fake: fakeProbe() },
      selection: ['fake'],
      modelOverride: 'zzz',
    });
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('✗ fake · model "zzz" is not listed in the harness config');
    expect(result.exec).not.toHaveBeenCalled();
  });

  it('passes the override through to the headless run', async () => {
    const result = await runProbeWith({
      registry: { fake: fakeProbe({ inspect: () => ({ baseUrl: `http://127.0.0.1:${PORT}/v1`, models: ['zzz', 'm1'], problems: [] }) }) },
      selection: ['fake'],
      modelOverride: 'zzz',
      servedModels: vi.fn(async (): Promise<string[] | null> => ['zzz', 'm1']),
    });
    expect(result.exitCode).toBe(0);
    const [argv] = result.exec.mock.calls[0];
    expect(argv).toContain('saros-proxy/zzz');
  });
});

// ---------------------------------------------------------------------------
// parseProbeArgs() — flag values are never the model id
// ---------------------------------------------------------------------------

describe('parseProbeArgs()', () => {
  it('skips the value of --port and keeps a later positional model', () => {
    expect(parseProbeArgs(['--port', '3000']).model).toBeUndefined();
    expect(parseProbeArgs(['--port', '3000', 'fake-model-b']).model).toBe('fake-model-b');
  });

  it('rejects --config and --host, which used to be accepted and ignored', () => {
    expect(parseProbeArgs(['--config', '/tmp/config.yaml']).error).toBe('unknown flag: --config');
    expect(parseProbeArgs(['--host', 'localhost']).error).toBe('unknown flag: --host');
  });

  it('parses --list and refuses to combine it with a model or --models', () => {
    expect(parseProbeArgs(['--list'])).toMatchObject({ listOnly: true, modelsOnly: false });
    expect(parseProbeArgs(['--list', 'fake-model-a']).error).toContain('cannot be combined');
    expect(parseProbeArgs(['--list', '--models']).error).toContain('cannot be combined');
  });

  it('accepts --model <id> and --model=<id>', () => {
    expect(parseProbeArgs(['--model', 'fake-model-b']).model).toBe('fake-model-b');
    expect(parseProbeArgs(['--model=fake-model-b']).model).toBe('fake-model-b');
  });

  it('rejects unknown flags and missing flag values', () => {
    expect(parseProbeArgs(['--bogus']).error).toContain('unknown flag');
    expect(parseProbeArgs(['--port']).error).toContain('requires a value');
    expect(parseProbeArgs(['a', 'b']).error).toContain('only one model');
  });

  it('rejects a second model given by flag or position, and an empty --model=', () => {
    expect(parseProbeArgs(['fake-model-b', '--model', 'other']).error).toContain('only one model');
    expect(parseProbeArgs(['--model', 'a', '--model=b']).error).toContain('only one model');
    expect(parseProbeArgs(['--model=']).error).toContain('requires a value');
  });

  it('accepts a valid --port and rejects an invalid one instead of dropping it', () => {
    expect(parseProbeArgs(['--port', '4500']).portValue).toBe(4500);
    const invalid = parseProbeArgs(['--port', 'nope']);
    expect(invalid.error).toBe('flag --port requires a valid port');
    expect(invalid.portValue).toBeUndefined();
    expect(parseProbeArgs(['--port', '']).error).toBe('flag --port requires a valid port');
    expect(parseProbeArgs(['--port', '70000']).error).toBe('flag --port requires a valid port');
  });

  it('detects --models and --help', () => {
    expect(parseProbeArgs(['--models'])).toMatchObject({ modelsOnly: true, help: false });
    expect(parseProbeArgs(['--help'])).toMatchObject({ help: true, modelsOnly: false });
    expect(parseProbeArgs(['-h'])).toMatchObject({ help: true, modelsOnly: false });
  });

  it('treats Object.prototype keys as positional model ids, not flags', () => {
    const names = ['valueOf', '__proto__', 'constructor', 'hasOwnProperty', 'toString'];
    for (const name of names) {
      const positional = parseProbeArgs([name]);
      expect(positional, name).toMatchObject({ model: name });
      expect(positional.error, name).toBeUndefined();
      expect(parseProbeArgs(['--models', name]), name).toMatchObject({ modelsOnly: true, model: name });
    }
  });
});

// ---------------------------------------------------------------------------
// readProbeSelection() / readConfigPort() / overlay lifecycle
// ---------------------------------------------------------------------------

describe('readProbeSelection()', () => {
  it('errors on corrupt JSON, a missing array and unknown ids, and dedupes', () => {
    const path = join(tmpRoot, 'harnesses.json');
    writeFileSync(path, '{not json', 'utf-8');
    expect(readProbeSelection(path).error).toContain('not valid JSON');
    writeFileSync(path, '{"harnesses":"omp"}', 'utf-8');
    expect(readProbeSelection(path).error).toContain('no harnesses array');
    writeFileSync(path, '{"harnesses":["ghost"]}', 'utf-8');
    expect(readProbeSelection(path).error).toContain('unknown harness id');
    writeFileSync(path, '{"harnesses":["omp","omp","dsh"]}', 'utf-8');
    expect(readProbeSelection(path)).toEqual({ ids: ['omp', 'dsh'] });
    writeFileSync(path, '{"harnesses":[]}', 'utf-8');
    expect(readProbeSelection(path)).toEqual({ ids: [] });
  });
});

describe('readConfigPort()', () => {
  it('reads the port without key validation and ignores a malformed file', () => {
    const path = join(tmpRoot, 'config.yaml');
    writeFileSync(path, 'port: 4500\nkeys: [enc:v1:garbage]\n', 'utf-8');
    expect(readConfigPort(path)).toBe(4500);
    writeFileSync(path, 'port: nope\n', 'utf-8');
    expect(readConfigPort(path)).toBeUndefined();
    writeFileSync(path, '[unclosed', 'utf-8');
    expect(readConfigPort(path)).toBeUndefined();
  });
});

describe('dsh overlay lifecycle', () => {
  it('copies routing fields only, writes 0600, and removes the file after the run', async () => {
    writeFileSync(configPaths.dsh, [
      '- id: llm-pi-ai',
      '  config:',
      '    providers:',
      '      saros-proxy:',
      '        baseUrl: http://127.0.0.1:3000/zen/go/v1',
      '        api: openai',
      '        apiKey: oc_sk_live_SECRET_ABC123456',
      '        headers: { authorization: "Bearer oc_sk_live_SECRET_ABC123456" }',
      '        models: [{ id: fake-model-a }]',
      '',
    ].join('\n'), 'utf-8');
    let seenPath = '';
    let seenContents = '';
    let seenMode = 0;
    const exec = vi.fn(async (argv: string[]): Promise<HarnessExecResult> => {
      seenPath = argv[argv.indexOf('--patch') + 1];
      seenContents = readFileSync(seenPath, 'utf-8');
      seenMode = statSync(seenPath).mode & 0o777;
      return { code: 0, stdout: 'ok', stderr: '', timedOut: false, missingBinary: false };
    });
    const result = await runProbeWith({ registry: makeProbes(), selection: ['dsh'], exec });
    expect(result.exitCode).toBe(0);
    expect(seenPath).toContain('probe-dsh-');
    expect(seenContents).toContain('baseUrl');
    expect(seenContents).not.toContain('oc_sk_live_SECRET_ABC123456');
    expect(seenMode).toBe(0o600);
    expect(existsSync(seenPath)).toBe(false);
    expect(existsSync(join(seenPath, '..'))).toBe(false);
  });

  it('reports a named failure when the overlay cannot be written', async () => {
    const stateDirFile = join(tmpRoot, 'state-is-a-file');
    writeFileSync(stateDirFile, 'x', 'utf-8');
    const probes = createHarnessProbes({ configPaths, stateDir: stateDirFile });
    const result = await runProbeWith({ registry: probes, selection: ['dsh'] });
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('✗ dsh ·');
  });
});

describe('exec failure mapping', () => {
  const failingExec = (result: Partial<HarnessExecResult>): ReturnType<typeof vi.fn> =>
    vi.fn(async (): Promise<HarnessExecResult> => ({
      code: 0, stdout: 'ok', stderr: '', timedOut: false, missingBinary: false, ...result,
    }));


  beforeEach(() => {
    writePiOmpFixture(configPaths.omp, {
      baseUrl: `http://127.0.0.1:${PORT}/zen/go/v1`,
      models: [{ id: 'fake-model-a' }],
    });
  });
  it('reports a signal death as such, not as a timeout', async () => {
    const result = await runProbeWith({ registry: makeProbes(), selection: ['omp'], exec: failingExec({ code: null, signal: 'SIGSEGV' }) });
    expect(result.output).toContain('✗ omp · killed by signal SIGSEGV');
  });

  it('reports a timeout even when the exit status is 0', async () => {
    const result = await runProbeWith({ registry: makeProbes(), selection: ['omp'], exec: failingExec({ timedOut: true }) });
    expect(result.output).toMatch(/✗ omp · timed out after/);
  });

  it('names EACCES and ENOBUFS instead of "exited null"', async () => {
    const eacces = await runProbeWith({ registry: makeProbes(), selection: ['omp'], exec: failingExec({ code: null, spawnError: 'EACCES' }) });
    expect(eacces.output).toContain('✗ omp · could not run omp: EACCES');
    const enobufs = await runProbeWith({ registry: makeProbes(), selection: ['omp'], exec: failingExec({ code: null, spawnError: 'ENOBUFS' }) });
    expect(enobufs.output).toContain('✗ omp · output exceeded the 16 MB buffer limit');
  });

  it('redacts credentials in the first stderr line', async () => {
    const result = await runProbeWith({
      registry: makeProbes(),
      selection: ['omp'],
      exec: failingExec({ code: 1, stderr: 'Incorrect API key provided: oc_sk_live_SECRET_ABC123456\n' }),
    });
    expect(result.output).toContain('exited 1');
    expect(result.output).toContain('[redacted-key]');
    expect(result.output).not.toContain('oc_sk_live_SECRET_ABC123456');
  });
});

describe('inspect() redaction and env placeholders', () => {
  it('redacts key material embedded in a YAML parse error', () => {
    writeFileSync(configPaths.omp, [
      'providers:',
      '  saros-proxy:',
      '    apiKey: oc_sk_live_SECRET_ABC123456',
      '    apiKey: duplicate',
      '',
    ].join('\n'), 'utf-8');
    const inspect = makeProbes().omp.inspect();
    const problem = inspect.problems.join(' ');
    expect(problem).toContain('not valid YAML');
    expect(problem).not.toContain('oc_sk_live_SECRET_ABC123456');
  });

  it('resolves {env:VAR} in baseURL', () => {
    vi.stubEnv('HARNESS_TEST_PROXY_URL', `http://127.0.0.1:${PORT}/zen/go/v1`);
    try {
      writePiOmpFixture(configPaths.omp, {
        baseUrl: '{env:HARNESS_TEST_PROXY_URL}',
        models: [{ id: 'fake-model-a' }],
      });
      expect(makeProbes().omp.inspect().problems).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
