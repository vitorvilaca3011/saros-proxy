/**
 * harness-config-install.test.ts — The harness config install matrix.
 *
 * Every case uses a fresh temporary HOME and the REAL writers (no `fs` mock):
 * the point is the file that ends up on disk, not only the result object.
 * Each assertion reads the content back and checks that foreign providers,
 * top-level keys and comment headers survived.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';

const mockHomeRef = vi.hoisted(() => ({ current: '' }));
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, homedir: () => mockHomeRef.current || actual.homedir() };
});

import { syncModelsToPiConfig, getDefaultPiConfigPath } from '../src/cli/pi-config.js';
import { syncModelsToOmpConfig, getDefaultOmpConfigPath } from '../src/cli/omp-config.js';
import { syncModelsToDshConfig, getDefaultDshConfigPath } from '../src/cli/dsh-config.js';
import { syncModelsToOpencodeConfig, getDefaultOpencodeConfigPath } from '../src/cli/opencode-config.js';
import {
  configureHarnesses,
  readHarnessSettings,
  updateHarnessSettings,
  syncModelsInAllHarnesses,
  writeHarnessSettings,
} from '../src/cli/harness-sync.js';
import { readHarnessConfigStatus } from '../src/cli/harness-state.js';
import type { HarnessId } from '../src/cli/harness-sync.js';

/** One canonical model, enough to prove the models array/map was rewritten. */
const MODELS_MAP: Record<string, unknown> = {
  'deepseek-v4-pro': {
    id: 'deepseek-v4-pro',
    name: 'DeepSeek V4 Pro',
    tool_call: true,
    reasoning: true,
    limit: { context: 1000000, output: 384000 },
    modalities: { input: ['text'], output: ['text'] },
    reasoning_options: [{ type: 'effort', values: ['low', 'high'] }],
  },
};

function createHome(): string {
  return mkdtempSync(`${tmpdir()}${sep}harness-install-test-`);
}

function removeHome(home: string): void {
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // Windows file-lock races — non-fatal
  }
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2), 'utf-8');
}

function writeYaml(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, stringifyYaml(value), 'utf-8');
}

function writeText(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, 'utf-8');
}

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, 'utf-8')) as Record<string, unknown>;
}

function readYaml(path: string): Record<string, unknown> {
  return parseYaml(readFileSync(path, 'utf-8')) as Record<string, unknown>;
}

function providerOf(config: Record<string, unknown>): Record<string, unknown> {
  return (config.providers as Record<string, unknown>)['saros-proxy'] as Record<string, unknown>;
}

function dshSarosProvider(path: string): Record<string, unknown> {
  const doc = parseYaml(readFileSync(path, 'utf-8')) as Array<Record<string, unknown>>;
  const row = doc.find((entry) => entry.id === 'llm-pi-ai') as Record<string, unknown>;
  const config = row.config as Record<string, unknown>;
  return (config.providers as Record<string, unknown>)['saros-proxy'] as Record<string, unknown>;
}

/** The opencode sync path reads the bundled catalog, not MODELS_MAP. */
function opencodeSaros(path: string): Record<string, unknown> {
  const config = readJson(path);
  return (config.provider as Record<string, unknown>)['saros-proxy'] as Record<string, unknown>;
}

describe('harness config install matrix', () => {
  let home: string;

  beforeEach(() => {
    home = createHome();
    mockHomeRef.current = home;
    // harnesses.json resolves through the OS-native state dir, not homedir.
    process.env.XDG_CONFIG_HOME = join(home, '.config');
    process.env.LOCALAPPDATA = join(home, 'AppData', 'Local');
  });

  afterEach(() => {
    mockHomeRef.current = '';
    removeHome(home);
  });

  describe('pi', () => {
    it('creates a complete provider stub when the file is absent', () => {
      const result = syncModelsToPiConfig(MODELS_MAP, 3999);
      expect(result.success).toBe(true);
      expect(result.created).toBe(true);

      const path = getDefaultPiConfigPath();
      expect(existsSync(path)).toBe(true);
      const saros = providerOf(readJson(path));
      expect(saros.name).toBe('Saros');
      expect(saros.apiKey).toBe('not-used');
      expect(saros.baseUrl).toBe('http://127.0.0.1:3999/zen/go/v1');
      expect(saros.api).toBe('openai-completions');
      expect(saros.compat).toMatchObject({
        supportsDeveloperRole: false,
        maxTokensField: 'max_tokens',
        supportsReasoningEffort: true,
      });
      expect(saros.models).toEqual([
        {
          id: 'deepseek-v4-pro',
          name: 'DeepSeek V4 Pro',
          reasoning: true,
          input: ['text'],
          contextWindow: 1000000,
          maxTokens: 384000,
          thinking: { mode: 'effort', efforts: ['low', 'high'] },
        },
      ]);
    });

    it('creates the provider without touching foreign providers and keys', () => {
      writeJson(getDefaultPiConfigPath(), {
        version: '1.0',
        providers: { lmstudio: { baseUrl: 'http://lm.local', models: [] } },
        settings: { theme: 'dark' },
      });

      const result = syncModelsToPiConfig(MODELS_MAP, 3000);
      expect(result.success).toBe(true);

      const written = readJson(getDefaultPiConfigPath());
      expect(written.version).toBe('1.0');
      expect(written.settings).toEqual({ theme: 'dark' });
      expect((written.providers as Record<string, unknown>).lmstudio).toEqual({
        baseUrl: 'http://lm.local',
        models: [],
      });
      expect(providerOf(written).baseUrl).toBe('http://127.0.0.1:3000/zen/go/v1');
    });

    it('completes an empty provider and replaces only models on a full one', () => {
      const path = getDefaultPiConfigPath();
      writeJson(path, { providers: { 'saros-proxy': {} } });
      expect(syncModelsToPiConfig(MODELS_MAP, 4242).success).toBe(true);
      expect(providerOf(readJson(path)).baseUrl).toBe('http://127.0.0.1:4242/zen/go/v1');

      writeJson(path, {
        providers: {
          'saros-proxy': {
            name: 'Mine',
            baseUrl: 'http://custom:1/v1',
            api: 'anthropic-messages',
            apiKey: 'user-key',
            extra: { keep: true },
            models: [{ id: 'stale-model' }],
          },
        },
      });
      expect(syncModelsToPiConfig(MODELS_MAP, 9999).success).toBe(true);
      const saros = providerOf(readJson(path));
      expect(saros.name).toBe('Mine');
      expect(saros.baseUrl).toBe('http://custom:1/v1');
      expect(saros.api).toBe('anthropic-messages');
      expect(saros.apiKey).toBe('user-key');
      expect(saros.extra).toEqual({ keep: true });
      expect((saros.models as Array<{ id: string }>).map((m) => m.id)).toEqual(['deepseek-v4-pro']);
    });

    it('rejects a non-empty provider without baseUrl and leaves the file untouched', () => {
      const path = getDefaultPiConfigPath();
      const original = JSON.stringify({ providers: { 'saros-proxy': { api: 'openai-completions' } } });
      writeText(path, original);

      const result = syncModelsToPiConfig(MODELS_MAP, 3000);
      expect(result.success).toBe(false);
      expect(result.error).toContain('has no baseUrl');
      expect(result.error).toContain(path);
      expect(readFileSync(path, 'utf-8')).toBe(original);
    });

    it('rejects a blank baseUrl instead of reporting success', () => {
      const path = getDefaultPiConfigPath();
      const original = JSON.stringify({ providers: { 'saros-proxy': { baseUrl: '' } } });
      writeText(path, original);

      const result = syncModelsToPiConfig(MODELS_MAP, 3000);
      expect(result.success).toBe(false);
      expect(result.error).toContain('has no baseUrl');
      expect(result.error).toContain(path);
      expect(readFileSync(path, 'utf-8')).toBe(original);
    });

    it('rejects malformed providers containers instead of overwriting them', () => {
      const path = getDefaultPiConfigPath();
      for (const value of ['user-value', null]) {
        const original = JSON.stringify({ providers: value, keep: 1 });
        writeText(path, original);

        const result = syncModelsToPiConfig(MODELS_MAP, 3000);
        expect(result.success).toBe(false);
        expect(result.error).toContain('malformed "providers"');
        expect(result.error).toContain(path);
        expect(readFileSync(path, 'utf-8')).toBe(original);
      }
    });

    it('is byte-identical on the second run', () => {
      syncModelsToPiConfig(MODELS_MAP, 3000);
      const first = readFileSync(getDefaultPiConfigPath(), 'utf-8');
      syncModelsToPiConfig(MODELS_MAP, 3000);
      expect(readFileSync(getDefaultPiConfigPath(), 'utf-8')).toBe(first);
    });

    it('reports invalid JSON without corrupting the file', () => {
      const path = getDefaultPiConfigPath();
      writeText(path, '{not json');
      const result = syncModelsToPiConfig(MODELS_MAP, 3000);
      expect(result.success).toBe(false);
      expect(result.error).toContain('invalid JSON');
      expect(readFileSync(path, 'utf-8')).toBe('{not json');
    });
  });

  describe('omp', () => {
    it('creates a complete provider stub when the file is absent', () => {
      const result = syncModelsToOmpConfig(MODELS_MAP, 3999);
      expect(result.success).toBe(true);
      expect(result.created).toBe(true);

      const path = getDefaultOmpConfigPath();
      const saros = providerOf(readYaml(path));
      expect(saros.apiKey).toBe('not-used');
      expect(saros.auth).toBe('none');
      expect(saros.baseUrl).toBe('http://127.0.0.1:3999/zen/go/v1');
      expect(saros.api).toBe('openai-completions');
      expect((saros.models as Array<{ id: string }>).map((m) => m.id)).toEqual(['deepseek-v4-pro']);
    });

    it('creates the provider without touching foreign providers and keys', () => {
      writeYaml(getDefaultOmpConfigPath(), {
        version: '1.0',
        providers: { lmstudio: { baseUrl: 'http://lm.local', models: [] } },
        settings: { theme: 'dark' },
      });

      expect(syncModelsToOmpConfig(MODELS_MAP, 3000).success).toBe(true);
      const written = readYaml(getDefaultOmpConfigPath());
      expect(written.settings).toEqual({ theme: 'dark' });
      expect((written.providers as Record<string, unknown>).lmstudio).toEqual({
        baseUrl: 'http://lm.local',
        models: [],
      });
      expect(providerOf(written).baseUrl).toBe('http://127.0.0.1:3000/zen/go/v1');
    });

    it('completes an empty provider and replaces only models on a full one', () => {
      const path = getDefaultOmpConfigPath();
      writeYaml(path, { providers: { 'saros-proxy': {} } });
      expect(syncModelsToOmpConfig(MODELS_MAP, 4242).success).toBe(true);
      expect(providerOf(readYaml(path)).baseUrl).toBe('http://127.0.0.1:4242/zen/go/v1');

      writeYaml(path, {
        providers: {
          'saros-proxy': {
            baseUrl: 'http://custom:1/v1',
            api: 'anthropic-messages',
            apiKey: 'user-key',
            extra: { keep: true },
            models: [{ id: 'stale-model' }],
          },
        },
      });
      expect(syncModelsToOmpConfig(MODELS_MAP, 9999).success).toBe(true);
      const saros = providerOf(readYaml(path));
      expect(saros.baseUrl).toBe('http://custom:1/v1');
      expect(saros.api).toBe('anthropic-messages');
      expect(saros.apiKey).toBe('user-key');
      expect(saros.extra).toEqual({ keep: true });
      expect((saros.models as Array<{ id: string }>).map((m) => m.id)).toEqual(['deepseek-v4-pro']);
    });

    it('rejects a non-empty provider without baseUrl and leaves the file untouched', () => {
      const path = getDefaultOmpConfigPath();
      const original = stringifyYaml({ providers: { 'saros-proxy': { api: 'openai-completions' } } });
      writeText(path, original);

      const result = syncModelsToOmpConfig(MODELS_MAP, 3000);
      expect(result.success).toBe(false);
      expect(result.error).toContain('has no baseUrl');
      expect(result.error).toContain(path);
      expect(readFileSync(path, 'utf-8')).toBe(original);
    });

    it('rejects a blank baseUrl instead of reporting success', () => {
      const path = getDefaultOmpConfigPath();
      const original = stringifyYaml({ providers: { 'saros-proxy': { baseUrl: '' } } });
      writeText(path, original);

      const result = syncModelsToOmpConfig(MODELS_MAP, 3000);
      expect(result.success).toBe(false);
      expect(result.error).toContain('has no baseUrl');
      expect(result.error).toContain(path);
      expect(readFileSync(path, 'utf-8')).toBe(original);
    });

    it('rejects malformed providers containers instead of overwriting them', () => {
      const path = getDefaultOmpConfigPath();
      for (const value of ['user-value', null]) {
        const original = stringifyYaml({ providers: value, keep: 1 });
        writeText(path, original);

        const result = syncModelsToOmpConfig(MODELS_MAP, 3000);
        expect(result.success).toBe(false);
        expect(result.error).toContain('malformed "providers"');
        expect(result.error).toContain(path);
        expect(readFileSync(path, 'utf-8')).toBe(original);
      }
    });

    it('is byte-identical on the second run', () => {
      syncModelsToOmpConfig(MODELS_MAP, 3000);
      const first = readFileSync(getDefaultOmpConfigPath(), 'utf-8');
      syncModelsToOmpConfig(MODELS_MAP, 3000);
      expect(readFileSync(getDefaultOmpConfigPath(), 'utf-8')).toBe(first);
    });

    it('reports invalid YAML without corrupting the file', () => {
      const path = getDefaultOmpConfigPath();
      writeText(path, 'providers: [unclosed');
      const result = syncModelsToOmpConfig(MODELS_MAP, 3000);
      expect(result.success).toBe(false);
      expect(result.error).toContain('invalid YAML');
      expect(readFileSync(path, 'utf-8')).toBe('providers: [unclosed');
    });
  });

  describe('dsh', () => {
    it('creates the patch layer with the llm-pi-ai row and provider, never cordis.yml', () => {
      const cordis = join(home, '.dsh', 'profiles', 'web', 'cordis.yml');
      writeText(cordis, '# generated at boot\n');

      const result = syncModelsToDshConfig(MODELS_MAP, 3999);
      expect(result.success).toBe(true);
      expect(result.created).toBe(true);

      const path = getDefaultDshConfigPath();
      const saros = dshSarosProvider(path);
      expect(saros.baseUrl).toBe('http://127.0.0.1:3999/zen/go/v1');
      expect(saros.api).toBe('openai-completions');
      expect(saros.apiKey).toBe('not-used');
      expect((saros.models as Array<{ id: string }>).map((m) => m.id)).toEqual(['deepseek-v4-pro']);
      expect(readFileSync(cordis, 'utf-8')).toBe('# generated at boot\n');
    });

    it('creates the row while preserving comments and other rows', () => {
      const path = getDefaultDshConfigPath();
      writeText(
        path,
        '# patch header\n# second line\n\n' + stringifyYaml([{ id: 'other-row', config: { keep: true } }]),
      );

      expect(syncModelsToDshConfig(MODELS_MAP, 3000).success).toBe(true);
      const text = readFileSync(path, 'utf-8');
      expect(text.startsWith('# patch header\n# second line')).toBe(true);
      const doc = parseYaml(text) as Array<Record<string, unknown>>;
      expect(doc.some((row) => row.id === 'other-row')).toBe(true);
      expect(dshSarosProvider(path).baseUrl).toBe('http://127.0.0.1:3000/zen/go/v1');
    });

    it('completes an empty provider while preserving sibling providers', () => {
      const path = getDefaultDshConfigPath();
      writeYaml(path, [
        {
          id: 'llm-pi-ai',
          config: {
            providers: {
              'saros-proxy': {},
              commandcode: { baseUrl: 'https://api.commandcode.ai' },
            },
          },
        },
      ]);

      expect(syncModelsToDshConfig(MODELS_MAP, 4242).success).toBe(true);
      const saros = dshSarosProvider(path);
      expect(saros.baseUrl).toBe('http://127.0.0.1:4242/zen/go/v1');
      expect(saros.api).toBe('openai-completions');
      expect(saros.apiKey).toBe('not-used');

      const doc = parseYaml(readFileSync(path, 'utf-8')) as Array<Record<string, unknown>>;
      const row = doc.find((entry) => entry.id === 'llm-pi-ai') as Record<string, unknown>;
      const providers = (row.config as Record<string, unknown>).providers as Record<string, unknown>;
      expect(providers.commandcode).toEqual({ baseUrl: 'https://api.commandcode.ai' });
    });

    it('replaces only models on a complete provider', () => {
      const path = getDefaultDshConfigPath();
      writeYaml(path, [
        {
          id: 'llm-pi-ai',
          config: {
            providers: {
              'saros-proxy': {
                baseUrl: 'http://custom:1/v1',
                api: 'anthropic-messages',
                apiKey: 'user-key',
                extra: { keep: true },
                models: [{ id: 'stale-model' }],
              },
            },
            extra: { a: 1 },
          },
        },
        { id: 'some-other-row', config: { whatever: true } },
      ]);

      expect(syncModelsToDshConfig(MODELS_MAP, 9999).success).toBe(true);
      const saros = dshSarosProvider(path);
      expect(saros.baseUrl).toBe('http://custom:1/v1');
      expect(saros.api).toBe('anthropic-messages');
      expect(saros.extra).toEqual({ keep: true });
      expect((saros.models as Array<{ id: string }>).map((m) => m.id)).toEqual(['deepseek-v4-pro']);
      const doc = parseYaml(readFileSync(path, 'utf-8')) as Array<Record<string, unknown>>;
      expect(doc.some((row) => row.id === 'some-other-row')).toBe(true);
    });

    it('rejects a non-empty provider without baseUrl and leaves the file untouched', () => {
      const path = getDefaultDshConfigPath();
      const original = stringifyYaml([
        { id: 'llm-pi-ai', config: { providers: { 'saros-proxy': { api: 'openai-completions' } } } },
      ]);
      writeText(path, original);

      const result = syncModelsToDshConfig(MODELS_MAP, 3000);
      expect(result.success).toBe(false);
      expect(result.error).toContain('has no baseUrl');
      expect(result.error).toContain(path);
      expect(readFileSync(path, 'utf-8')).toBe(original);
    });

    it('rejects a blank baseUrl instead of reporting success', () => {
      const path = getDefaultDshConfigPath();
      const original = stringifyYaml([
        { id: 'llm-pi-ai', config: { providers: { 'saros-proxy': { baseUrl: '' } } } },
      ]);
      writeText(path, original);

      const result = syncModelsToDshConfig(MODELS_MAP, 3000);
      expect(result.success).toBe(false);
      expect(result.error).toContain('has no baseUrl');
      expect(result.error).toContain(path);
      expect(readFileSync(path, 'utf-8')).toBe(original);
    });

    it('is byte-identical on the second run', () => {
      syncModelsToDshConfig(MODELS_MAP, 3000);
      const first = readFileSync(getDefaultDshConfigPath(), 'utf-8');
      syncModelsToDshConfig(MODELS_MAP, 3000);
      expect(readFileSync(getDefaultDshConfigPath(), 'utf-8')).toBe(first);
    });

    it('reports invalid YAML without corrupting the file', () => {
      const path = getDefaultDshConfigPath();
      writeText(path, 'rows: [unclosed');
      const result = syncModelsToDshConfig(MODELS_MAP, 3000);
      expect(result.success).toBe(false);
      expect(result.error).toContain('invalid YAML');
      expect(readFileSync(path, 'utf-8')).toBe('rows: [unclosed');
    });
  });

  describe('opencode', () => {
    it('creates a complete provider when the file is absent', () => {
      const result = syncModelsToOpencodeConfig({ port: 3999 });
      expect(result.success).toBe(true);
      expect(result.created).toBe(true);

      const path = getDefaultOpencodeConfigPath();
      expect(path.endsWith('opencode.jsonc')).toBe(true);
      const saros = opencodeSaros(path);
      expect(saros.npm).toBe('@ai-sdk/openai-compatible');
      expect(saros.name).toBe('Saros');
      expect((saros.options as Record<string, unknown>).baseURL).toBe(
        'http://127.0.0.1:3999/zen/go/v1',
      );
      expect(Object.keys(saros.models as Record<string, unknown>).length).toBeGreaterThan(0);
    });

    it('creates the provider without touching the rest of the file', () => {
      writeJson(getDefaultOpencodeConfigPath(), { plugins: ['x'], theme: 'dark' });
      expect(syncModelsToOpencodeConfig({ port: 3000 }).success).toBe(true);

      const written = readJson(getDefaultOpencodeConfigPath());
      expect(written.plugins).toEqual(['x']);
      expect(written.theme).toBe('dark');
      expect((opencodeSaros(getDefaultOpencodeConfigPath()).options as Record<string, unknown>).baseURL)
        .toBe('http://127.0.0.1:3000/zen/go/v1');
    });

    it('completes an empty provider and replaces only models on a full one', () => {
      const path = getDefaultOpencodeConfigPath();
      writeJson(path, { provider: { 'saros-proxy': {} } });
      expect(syncModelsToOpencodeConfig({ port: 4242 }).success).toBe(true);
      expect((opencodeSaros(path).options as Record<string, unknown>).baseURL)
        .toBe('http://127.0.0.1:4242/zen/go/v1');

      writeJson(path, {
        provider: {
          'saros-proxy': {
            npm: '@ai-sdk/openai-compatible',
            name: 'Mine',
            options: { baseURL: 'http://custom:1/v1' },
            extra: { keep: true },
            models: { 'stale-model': { id: 'stale-model' } },
          },
        },
      });
      expect(syncModelsToOpencodeConfig({ port: 9999 }).success).toBe(true);
      const saros = opencodeSaros(path);
      expect(saros.name).toBe('Mine');
      expect((saros.options as Record<string, unknown>).baseURL).toBe('http://custom:1/v1');
      expect(saros.extra).toEqual({ keep: true });
      expect(saros.models).not.toHaveProperty('stale-model');
      expect(Object.keys(saros.models as Record<string, unknown>).length).toBeGreaterThan(0);
    });

    it('rejects a non-empty provider without npm/options.baseURL and leaves the file untouched', () => {
      const path = getDefaultOpencodeConfigPath();
      const original = JSON.stringify({ provider: { 'saros-proxy': { npm: 'x' } } });
      writeText(path, original);

      const result = syncModelsToOpencodeConfig({ port: 3000 });
      expect(result.success).toBe(false);
      expect(result.error).toContain('has no npm or options.baseURL');
      expect(result.error).toContain(path);
      expect(readFileSync(path, 'utf-8')).toBe(original);
    });

    it('rejects blank npm/baseURL instead of reporting success', () => {
      const path = getDefaultOpencodeConfigPath();
      const cases = [
        { provider: { 'saros-proxy': { npm: '', options: { baseURL: 'http://127.0.0.1:1/v1' } } } },
        { provider: { 'saros-proxy': { npm: '@ai-sdk/openai-compatible', options: { baseURL: '' } } } },
      ];
      for (const value of cases) {
        const original = JSON.stringify(value);
        writeText(path, original);

        const result = syncModelsToOpencodeConfig({ port: 3000 });
        expect(result.success).toBe(false);
        expect(result.error).toContain('has no npm or options.baseURL');
        expect(result.error).toContain(path);
        expect(readFileSync(path, 'utf-8')).toBe(original);
      }
    });

    it('rejects malformed provider containers instead of overwriting them', () => {
      const path = getDefaultOpencodeConfigPath();
      for (const value of ['x', null]) {
        const original = JSON.stringify({ provider: value, keep: 1 });
        writeText(path, original);

        const result = syncModelsToOpencodeConfig({ port: 3000 });
        expect(result.success).toBe(false);
        expect(result.error).toContain('malformed "provider"');
        expect(result.error).toContain(path);
        expect(readFileSync(path, 'utf-8')).toBe(original);
      }
    });

    it('rejects a top-level JSON array instead of reporting success', () => {
      const path = getDefaultOpencodeConfigPath();
      writeText(path, '[]');

      const result = syncModelsToOpencodeConfig({ port: 3000 });
      expect(result.success).toBe(false);
      expect(result.error).toContain(path);
      expect(result.error).toContain('must be a JSON object');
      expect(readFileSync(path, 'utf-8')).toBe('[]');
    });

    it('is byte-identical on the second run', () => {
      syncModelsToOpencodeConfig({ port: 3000 });
      const first = readFileSync(getDefaultOpencodeConfigPath(), 'utf-8');
      syncModelsToOpencodeConfig({ port: 3000 });
      expect(readFileSync(getDefaultOpencodeConfigPath(), 'utf-8')).toBe(first);
    });

    it('reports invalid JSON without corrupting the file', () => {
      const path = getDefaultOpencodeConfigPath();
      writeText(path, '{not json');
      const result = syncModelsToOpencodeConfig({ port: 3000 });
      expect(result.success).toBe(false);
      expect(readFileSync(path, 'utf-8')).toBe('{not json');
    });
  });
});

describe('configharness configures what it enables', () => {
  let home: string;

  beforeEach(() => {
    home = createHome();
    mockHomeRef.current = home;
    // harnesses.json resolves through the OS-native state dir, not homedir.
    process.env.XDG_CONFIG_HOME = join(home, '.config');
    process.env.LOCALAPPDATA = join(home, 'AppData', 'Local');
  });

  afterEach(() => {
    mockHomeRef.current = '';
    removeHome(home);
  });

  it('starts from an empty selection on a fresh HOME: pi only, nothing implicit', async () => {
    expect(readHarnessSettings()).toEqual(['opencode']); // legacy sync default
    const ids = updateHarnessSettings({ add: ['pi'], remove: [], clear: false });
    expect(ids).toEqual(['pi']);
    expect(readHarnessSettings()).toEqual(['pi']);

    const results = await configureHarnesses(['pi'], 3999);
    expect(results).toEqual([
      { harness: 'pi', result: expect.objectContaining({ success: true, created: true }) },
    ]);
    expect(existsSync(getDefaultPiConfigPath())).toBe(true);
    expect(providerOf(JSON.parse(readFileSync(getDefaultPiConfigPath(), 'utf-8'))).baseUrl)
      .toBe('http://127.0.0.1:3999/zen/go/v1');
  });

  it('creates the dsh patch layer on a fresh HOME', async () => {
    const ids = updateHarnessSettings({ add: ['dsh'], remove: [], clear: false });
    expect(ids).toEqual(['dsh']);

    const results = await configureHarnesses(['dsh'], 3000);
    expect(results[0].result.success).toBe(true);
    expect(existsSync(getDefaultDshConfigPath())).toBe(true);
    expect(dshSarosProvider(getDefaultDshConfigPath()).baseUrl).toBe(
      'http://127.0.0.1:3000/zen/go/v1',
    );
  });

  it('sync-models fails naming the harness and path when the provider has no baseUrl', async () => {
    const path = getDefaultPiConfigPath();
    const original = JSON.stringify({ providers: { 'saros-proxy': { api: 'openai-completions' } } });
    writeText(path, original);
    writeHarnessSettings(['pi']);

    const results = await syncModelsInAllHarnesses();
    expect(results).toHaveLength(1);
    expect(results[0].harness).toBe('pi');
    expect(results[0].result.success).toBe(false);
    expect(results[0].result.error).toContain(path);
    expect(readFileSync(path, 'utf-8')).toBe(original);
  });
});

describe('overview harness state', () => {
  let home: string;

  beforeEach(() => {
    home = createHome();
    mockHomeRef.current = home;
    // harnesses.json resolves through the OS-native state dir, not homedir.
    process.env.XDG_CONFIG_HOME = join(home, '.config');
    process.env.LOCALAPPDATA = join(home, 'AppData', 'Local');
  });

  afterEach(() => {
    mockHomeRef.current = '';
    removeHome(home);
  });

  const ALL: HarnessId[] = ['opencode', 'pi', 'omp', 'dsh'];

  it('reports missing config on a fresh HOME', () => {
    for (const harness of ALL) {
      expect(readHarnessConfigStatus(harness)).toMatchObject({
        harness,
        state: 'missing config',
      });
    }
  });

  it('reports configured after the writers run', async () => {
    await configureHarnesses(ALL, 3000);
    for (const harness of ALL) {
      expect(readHarnessConfigStatus(harness).state, harness).toBe('configured');
    }
  });

  it('reports enabled, not configured for an empty, blank or invalid provider', () => {
    writeJson(getDefaultPiConfigPath(), { providers: { 'saros-proxy': {} } });
    expect(readHarnessConfigStatus('pi').state).toBe('enabled, not configured');

    writeJson(getDefaultPiConfigPath(), { providers: { 'saros-proxy': { baseUrl: '' } } });
    expect(readHarnessConfigStatus('pi').state).toBe('enabled, not configured');

    writeJson(getDefaultOpencodeConfigPath(), {
      provider: {
        'saros-proxy': { npm: '@ai-sdk/openai-compatible', options: { baseURL: '' } },
      },
    });
    expect(readHarnessConfigStatus('opencode').state).toBe('enabled, not configured');

    writeText(getDefaultPiConfigPath(), '{not json');
    expect(readHarnessConfigStatus('pi').state).toBe('enabled, not configured');
  });
});
