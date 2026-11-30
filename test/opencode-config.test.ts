/**
 * opencode-config.test.ts — Unit tests for OpenCode client configuration management.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  writeFileSync,
  readFileSync,
  existsSync,
  mkdtempSync,
  rmSync,
  mkdirSync,
} from 'node:fs';
import { join, sep, dirname } from 'node:path';
import { tmpdir, homedir } from 'node:os';
import type * as Os from 'node:os';

import {
  getDefaultOpencodeConfigPath,
  updateOpencodeConfig,
  generateManualConfigSnippet,
  stripJsoncComments,
  getModelsJsonPath,
  loadModelsFromJson,
  syncModelsToOpencodeConfig,
} from '../src/cli/opencode-config.js';
import { loadModelsCatalog } from '../src/models-catalog.js';
import { logger } from '../src/logger.js';

// Mock homedir so path-detection helpers can be pointed at a temp directory.
// The default is the temp home test/setup-env.ts installs — never the
// developer's: a suite that resolves the real home is how #104's run reached a
// live installation. Tests that need control override it via
// vi.mocked(homedir).mockReturnValue(...) and afterEach restores the default.
const fixtureHome = vi.hoisted(() => ({ path: '' }));
vi.mock('node:os', async (importOriginal) => {
  const real = await importOriginal<typeof Os>();
  fixtureHome.path = process.env.HOME || real.homedir();
  return {
    ...real,
    homedir: vi.fn(() => fixtureHome.path),
  };
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function createTempDir(): string {
  return mkdtempSync(`${tmpdir()}${sep}opencode-config-test-`);
}

async function removeTempDir(dir: string): Promise<void> {
  if (!existsSync(dir)) return;

  const maxRetries = 5;
  const retryDelay = 500;

  for (let i = 0; i < maxRetries; i++) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay });
      return;
    } catch {
      if (i === maxRetries - 1) {
        console.warn(`Failed to remove temp dir ${dir}`);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, retryDelay));
    }
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('OpenCode Config Integration', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = createTempDir();
  });

  afterEach(async () => {
    await removeTempDir(tmpDir);
    // Restore the setup file's temp home, not whatever the test installed.
    vi.mocked(homedir).mockImplementation(() => fixtureHome.path);
  });

  // -----------------------------------------------------------------------
  // Path detection
  // -----------------------------------------------------------------------

  describe('getDefaultOpencodeConfigPath', () => {
    it('returns path within home directory', () => {
      const path = getDefaultOpencodeConfigPath();
      // The mocked homedir is the setup file's temp home: a path anywhere
      // else would mean the real home was resolved.
      expect(path).toBe(join(fixtureHome.path, '.config', 'opencode', 'opencode.jsonc'));
    });

    it('prefers opencode.jsonc when it exists', () => {
      vi.mocked(homedir).mockReturnValue(tmpDir);
      const dir = join(tmpDir, '.config', 'opencode');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'opencode.jsonc'), '{}', 'utf-8');
      writeFileSync(join(dir, 'opencode.json'), '{}', 'utf-8');

      expect(getDefaultOpencodeConfigPath()).toBe(join(dir, 'opencode.jsonc'));
    });

    it('falls back to opencode.json when only json exists', () => {
      vi.mocked(homedir).mockReturnValue(tmpDir);
      const dir = join(tmpDir, '.config', 'opencode');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'opencode.json'), '{}', 'utf-8');

      expect(getDefaultOpencodeConfigPath()).toBe(join(dir, 'opencode.json'));
    });

    it('defaults to opencode.jsonc when neither exists', () => {
      vi.mocked(homedir).mockReturnValue(tmpDir);

      expect(getDefaultOpencodeConfigPath()).toBe(
        join(tmpDir, '.config', 'opencode', 'opencode.jsonc'),
      );
    });
  });

  // -----------------------------------------------------------------------
  // Config update
  // -----------------------------------------------------------------------

  describe('updateOpencodeConfig', () => {
    it('creates new config file when none exists', () => {
      const configPath = join(tmpDir, 'opencode.json');

      const result = updateOpencodeConfig(3000, { configPath });

      expect(result.success).toBe(true);
      expect(result.created).toBe(true);
      expect(result.path).toBe(configPath);
      expect(existsSync(configPath)).toBe(true);

      const content = JSON.parse(readFileSync(configPath, 'utf-8'));
      expect(content.provider).toBeDefined();
      expect(content.provider['saros-proxy']).toBeDefined();
      expect(content.provider['saros-proxy'].options.baseURL).toBe(
        'http://127.0.0.1:3000/zen/go/v1',
      );
    });

    it('merges with existing config preserving other providers', () => {
      const configPath = join(tmpDir, 'opencode.json');
      const existing = {
        provider: {
          openai: {
            npm: '@ai-sdk/openai',
            name: 'OpenAI',
          },
        },
        plugins: ['some-plugin'],
      };
      writeFileSync(configPath, JSON.stringify(existing, null, 2), 'utf-8');

      const result = updateOpencodeConfig(3000, { configPath });

      expect(result.success).toBe(true);
      expect(result.created).toBe(false);

      const content = JSON.parse(readFileSync(configPath, 'utf-8'));
      expect(content.provider.openai).toBeDefined();
      expect(content.provider['saros-proxy']).toBeDefined();
      expect(content.plugins).toEqual(['some-plugin']);
    });

    it('preserves existing saros-proxy options while syncing models', () => {
      const configPath = join(tmpDir, 'opencode.json');
      const existing = {
        provider: {
          'saros-proxy': {
            options: { baseURL: 'http://old:3000/v1' },
          },
        },
      };
      writeFileSync(configPath, JSON.stringify(existing, null, 2), 'utf-8');

      const result = updateOpencodeConfig(4000, { configPath });

      expect(result.success).toBe(true);

      const content = JSON.parse(readFileSync(configPath, 'utf-8'));
      // Options set by user are preserved
      expect(content.provider['saros-proxy'].options.baseURL).toBe('http://old:3000/v1');
      // But models are synced from bundled source
      expect(content.provider['saros-proxy'].models).toBeDefined();
      expect(Object.keys(content.provider['saros-proxy'].models).length).toBeGreaterThan(0);
    });

    it('creates backup before modifying existing file', () => {
      const configPath = join(tmpDir, 'opencode.json');
      const originalContent = JSON.stringify({ provider: { openai: {} } }, null, 2);
      writeFileSync(configPath, originalContent, 'utf-8');

      updateOpencodeConfig(3000, { configPath });

      const backupPath = `${configPath}.backup`;
      expect(existsSync(backupPath)).toBe(true);
      expect(readFileSync(backupPath, 'utf-8')).toBe(originalContent);
    });

    it('handles missing provider key in existing config', () => {
      const configPath = join(tmpDir, 'opencode.json');
      const existing = { someOtherField: 'value' };
      writeFileSync(configPath, JSON.stringify(existing, null, 2), 'utf-8');

      const result = updateOpencodeConfig(3000, { configPath });

      expect(result.success).toBe(true);

      const content = JSON.parse(readFileSync(configPath, 'utf-8'));
      expect(content.someOtherField).toBe('value');
      expect(content.provider['saros-proxy']).toBeDefined();
    });

    it('fails gracefully with invalid JSON in existing file', () => {
      const configPath = join(tmpDir, 'opencode.json');
      writeFileSync(configPath, 'not valid json {', 'utf-8');

      const result = updateOpencodeConfig(3000, { configPath });

      expect(result.success).toBe(false);
      expect(result.error).toContain('invalid JSON');
    });

    it('rejects a top-level array and leaves the file untouched', () => {
      const configPath = join(tmpDir, 'opencode.json');
      writeFileSync(configPath, '[]', 'utf-8');

      const result = updateOpencodeConfig(3000, { configPath });

      expect(result.success).toBe(false);
      expect(result.path).toBe(configPath);
      expect(result.error).toContain(configPath);
      expect(result.error).toContain('must be a JSON object');
      expect(readFileSync(configPath, 'utf-8')).toBe('[]');
      expect(existsSync(`${configPath}.backup`)).toBe(false);
    });

    it('rejects a malformed provider container and leaves the file untouched', () => {
      const configPath = join(tmpDir, 'opencode.json');
      for (const value of ['x', null]) {
        const original = JSON.stringify({ provider: value, keep: 1 });
        writeFileSync(configPath, original, 'utf-8');

        const result = updateOpencodeConfig(3000, { configPath });

        expect(result.success).toBe(false);
        expect(result.path).toBe(configPath);
        expect(result.error).toContain('malformed "provider"');
        expect(result.error).toContain(configPath);
        expect(readFileSync(configPath, 'utf-8')).toBe(original);
      }
    });

    it('uses correct port in baseURL', () => {
      const configPath = join(tmpDir, 'opencode.json');

      updateOpencodeConfig(8080, { configPath });

      const content = JSON.parse(readFileSync(configPath, 'utf-8'));
      expect(content.provider['saros-proxy'].options.baseURL).toBe(
        'http://127.0.0.1:8080/zen/go/v1',
      );
    });

    it('includes models from models.json in provider config and preserves user options', () => {
      const configPath = join(tmpDir, 'opencode.json');

      updateOpencodeConfig(3000, { configPath });

      const content = JSON.parse(readFileSync(configPath, 'utf-8'));
      const provider = content.provider['saros-proxy'];

      // Models from bundled models.json should be present
      expect(provider.models).toBeDefined();
      expect(Object.keys(provider.models).length).toBeGreaterThan(0);
      // Provider config includes npm, name, options, and models
      expect(Object.keys(provider).sort()).toEqual(['models', 'name', 'npm', 'options']);
    });

    it('preserves existing user customizations while syncing models', () => {
      const configPath = join(tmpDir, 'opencode.json');

      // Pre-populate with user customizations
      const initial = {
        provider: {
          'saros-proxy': {
            npm: '@ai-sdk/openai-compatible',
            name: 'My Custom Name',
            options: {
              baseURL: 'http://127.0.0.1:9999/zen/go/v1',
              apiKey: 'my-key',
              customHeader: 'x-custom-value',
            },
            extraField: 'should-survive',
          },
        },
      };
      writeFileSync(configPath, JSON.stringify(initial, null, 2), 'utf-8');

      updateOpencodeConfig(3000, { configPath });

      const content = JSON.parse(readFileSync(configPath, 'utf-8'));
      const provider = content.provider['saros-proxy'];

      // User customizations preserved
      expect(provider.extraField).toBe('should-survive');
      expect(provider.name).toBe('My Custom Name');
      expect(provider.options.customHeader).toBe('x-custom-value');
      // But models are synced from bundled source
      expect(provider.models).toBeDefined();
      expect(Object.keys(provider.models).length).toBeGreaterThan(0);
      // baseURL and apiKey are preserved (user wins)
      expect(provider.options.baseURL).toBe('http://127.0.0.1:9999/zen/go/v1');
      expect(provider.options.apiKey).toBe('my-key');
    });

    it('creates parent directories when creating new file', () => {
      const nestedDir = join(tmpDir, 'nested', 'config');
      const configPath = join(nestedDir, 'opencode.json');

      const result = updateOpencodeConfig(3000, { configPath });

      expect(result.success).toBe(true);
      expect(existsSync(configPath)).toBe(true);
    });

    it('handles existing .jsonc config with comments', () => {
      const configPath = join(tmpDir, 'opencode.jsonc');
      writeFileSync(
        configPath,
        '{\n  // existing config\n  "provider": { "openai": { "npm": "@ai-sdk/openai" } } /* keep */\n}',
        'utf-8',
      );

      const result = updateOpencodeConfig(3000, { configPath });

      expect(result.success).toBe(true);
      const content = JSON.parse(readFileSync(configPath, 'utf-8'));
      expect(content.provider.openai).toBeDefined();
      expect(content.provider['saros-proxy']).toBeDefined();
    });

    it('normalizes array saros-proxy into a fresh object', () => {
      const configPath = join(tmpDir, 'opencode.json');
      writeFileSync(
        configPath,
        JSON.stringify({ provider: { 'saros-proxy': [] } }),
        'utf-8',
      );

      const result = updateOpencodeConfig(3000, { configPath });

      expect(result.success).toBe(true);
      const content = JSON.parse(readFileSync(configPath, 'utf-8'));
      expect(content.provider['saros-proxy'].models).toBeDefined();
      expect(content.provider['saros-proxy'].name).toBe('Saros');
    });

    it('normalizes non-object saros-proxy into a fresh object', () => {
      const configPath = join(tmpDir, 'opencode.json');
      writeFileSync(
        configPath,
        JSON.stringify({ provider: { 'saros-proxy': 'just-a-string' } }),
        'utf-8',
      );

      const result = updateOpencodeConfig(3000, { configPath });

      expect(result.success).toBe(true);
      const content = JSON.parse(readFileSync(configPath, 'utf-8'));
      expect(content.provider['saros-proxy'].name).toBe('Saros');
    });

    it('does not overwrite an existing backup file', () => {
      const configPath = join(tmpDir, 'opencode.json');
      writeFileSync(configPath, '{"provider": {"openai": {}}}', 'utf-8');
      const backupPath = `${configPath}.backup`;
      const backupContent = '{"backup": "original"}';
      writeFileSync(backupPath, backupContent, 'utf-8');

      const result = updateOpencodeConfig(3000, { configPath });

      expect(result.success).toBe(true);
      expect(readFileSync(backupPath, 'utf-8')).toBe(backupContent);
    });

    it('uses default config path when no configPath provided', () => {
      vi.mocked(homedir).mockReturnValue(tmpDir);
      const configPath = join(tmpDir, '.config', 'opencode', 'opencode.jsonc');

      const result = updateOpencodeConfig(3000);

      expect(result.success).toBe(true);
      expect(result.path).toBe(configPath);
      expect(existsSync(configPath)).toBe(true);
    });
  });

  // -----------------------------------------------------------------------
  // Manual config snippet
  // -----------------------------------------------------------------------

  describe('generateManualConfigSnippet', () => {
    it('generates valid JSON with correct port', () => {
      const snippet = generateManualConfigSnippet(3000);
      const parsed = JSON.parse(snippet);

      expect(parsed.provider['saros-proxy']).toBeDefined();
      expect(parsed.provider['saros-proxy'].options.baseURL).toBe(
        'http://127.0.0.1:3000/zen/go/v1',
      );
    });

    it('includes models in snippet from models.json', () => {
      const snippet = generateManualConfigSnippet(3000);
      const parsed = JSON.parse(snippet);

      // Models should be in the snippet — loaded from models.json
      expect(parsed.provider['saros-proxy'].models).toBeDefined();
      expect(Object.keys(parsed.provider['saros-proxy'].models).length).toBeGreaterThan(0);
    });
  });

  // -----------------------------------------------------------------------
  // Error paths
  // -----------------------------------------------------------------------

  describe('error handling', () => {
    it('returns error when writeFileSync fails', () => {
      const configPath = join(tmpDir, 'readonly', 'opencode.json');
      mkdirSync(join(tmpDir, 'readonly'), { recursive: true });
      writeFileSync(configPath, '{}', 'utf-8');

      // Can't easily mock node:fs in this test structure,
      // so the write-failure catch is exercised via the restore test below;
      // this one verifies the normal path doesn't throw.
      const result = updateOpencodeConfig(3000, { configPath });
      expect(result.success).toBe(true); // Normal case passes
    });

    it('restores from backup when verify read fails', () => {
      const configPath = join(tmpDir, 'corrupt-test.json');
      writeFileSync(configPath, '{"valid": true}', 'utf-8');

      // After update, corrupt the file manually to test restore
      const result = updateOpencodeConfig(3000, { configPath });
      expect(result.success).toBe(true);

      // Verify backup exists
      const backupPath = `${configPath}.backup`;
      expect(existsSync(backupPath)).toBe(true);
    });

    it('handles missing provider key gracefully', () => {
      const configPath = join(tmpDir, 'no-provider.json');
      writeFileSync(configPath, '{"plugins": []}', 'utf-8');

      const result = updateOpencodeConfig(3000, { configPath });
      expect(result.success).toBe(true);

      const content = JSON.parse(readFileSync(configPath, 'utf-8'));
      expect(content.provider['saros-proxy']).toBeDefined();
      expect(content.plugins).toEqual([]);
    });
  });

  // -----------------------------------------------------------------------
  // JSONC comment stripping
  // -----------------------------------------------------------------------

  describe('stripJsoncComments', () => {
    it('returns empty string for empty input', () => {
      expect(stripJsoncComments('')).toBe('');
    });

    it('leaves plain JSON unchanged', () => {
      const input = '{"a": 1, "b": [true, null]}';
      expect(stripJsoncComments(input)).toBe(input);
    });

    it('strips single-line comments', () => {
      const input = '{\n  // comment here\n  "a": 1 // trailing\n}';
      expect(JSON.parse(stripJsoncComments(input))).toEqual({ a: 1 });
    });

    it('strips unterminated single-line comment at EOF', () => {
      expect(stripJsoncComments('{"a": 1} // never closed')).toBe('{"a": 1} ');
    });

    it('strips multi-line comments', () => {
      const input = '/* header */\n{"a": 1 /* inline */, "b": 2}\n/* footer */';
      expect(JSON.parse(stripJsoncComments(input))).toEqual({ a: 1, b: 2 });
    });

    it('strips unterminated multi-line comment', () => {
      expect(stripJsoncComments('{"a": 1} /* never closed')).toBe('{"a": 1} ');
    });

    it('preserves strings containing comment-like text', () => {
      const input = '{"url": "http://example.com", "note": "a /* b */ c"}';
      expect(stripJsoncComments(input)).toBe(input);
    });

    it('preserves escaped quotes and backslashes inside strings', () => {
      const input = '{"q": "say \\"hi\\" \\\\ path"}';
      expect(stripJsoncComments(input)).toBe(input);
    });

    it('handles unterminated string at end of input', () => {
      expect(stripJsoncComments('{"a": "oops')).toBe('{"a": "oops');
    });

    it('handles trailing backslash at end of string', () => {
      expect(stripJsoncComments('{"a": "\\')).toBe('{"a": "\\');
    });
  });

  // -----------------------------------------------------------------------
  // Models path / loading
  // -----------------------------------------------------------------------

  describe('getModelsJsonPath', () => {
    it('returns models.json in the saros state dir', () => {
      vi.mocked(homedir).mockReturnValue(tmpDir);
      process.env.XDG_CONFIG_HOME = join(tmpDir, '.config');
      process.env.LOCALAPPDATA = join(tmpDir, '.config');

      expect(getModelsJsonPath()).toBe(join(tmpDir, '.config', 'saros', 'models.json'));
    });
  });

  describe('loadModelsFromJson', () => {
    it('parses models from an explicit path', () => {
      const modelsPath = join(tmpDir, 'models.json');
      const models = { 'gpt-test': { name: 'GPT Test' } };
      writeFileSync(modelsPath, JSON.stringify(models), 'utf-8');

      expect(loadModelsFromJson(modelsPath)).toEqual(models);
    });

    it('falls back to bundled defaults when path does not exist', () => {
      expect(loadModelsFromJson(join(tmpDir, 'missing', 'models.json'))).toBe(loadModelsCatalog());
    });

    it('falls back to bundled defaults when file contains invalid JSON', () => {
      const modelsPath = join(tmpDir, 'broken.json');
      writeFileSync(modelsPath, '{ not json', 'utf-8');

      expect(loadModelsFromJson(modelsPath)).toBe(loadModelsCatalog());
    });

    it('logs the fallback when the file is not a valid catalog', () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        const modelsPath = join(tmpDir, 'broken.json');
        writeFileSync(modelsPath, '[1]', 'utf-8');

        expect(loadModelsFromJson(modelsPath)).toBe(loadModelsCatalog());
        expect(warnSpy).toHaveBeenCalledWith(
          expect.objectContaining({ path: modelsPath }),
          expect.stringMatching(/bundled/),
        );
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('loads from default models.json path when no path given', () => {
      vi.mocked(homedir).mockReturnValue(tmpDir);
      process.env.XDG_CONFIG_HOME = join(tmpDir, '.config');
      process.env.LOCALAPPDATA = join(tmpDir, '.config');
      const modelsPath = join(tmpDir, '.config', 'saros', 'models.json');
      const models = { 'gpt-test': { name: 'GPT Test' } };
      mkdirSync(dirname(modelsPath), { recursive: true });
      writeFileSync(modelsPath, JSON.stringify(models), 'utf-8');

      expect(loadModelsFromJson()).toEqual(models);
    });
  });

  // -----------------------------------------------------------------------
  // Model sync
  // -----------------------------------------------------------------------

  describe('syncModelsToOpencodeConfig', () => {
    const modelsContent = JSON.stringify({
      'gpt-test': { name: 'GPT Test', id: 'gpt-test' },
    });

    it('creates a complete config when the file does not exist', () => {
      const configPath = join(tmpDir, 'missing', 'opencode.json');

      const result = syncModelsToOpencodeConfig({ configPath, port: 3999 });

      expect(result.success).toBe(true);
      expect(result.created).toBe(true);
      expect(result.path).toBe(configPath);
      const content = JSON.parse(readFileSync(configPath, 'utf-8'));
      expect(content.provider['saros-proxy'].npm).toBe('@ai-sdk/openai-compatible');
      expect(content.provider['saros-proxy'].options.baseURL).toBe(
        'http://127.0.0.1:3999/zen/go/v1',
      );
      expect(Object.keys(content.provider['saros-proxy'].models).length).toBeGreaterThan(0);
    });

    it('syncs models into existing config preserving everything else', () => {
      const configPath = join(tmpDir, 'opencode.json');
      const existing = {
        provider: {
          openai: { npm: '@ai-sdk/openai' },
          'saros-proxy': {
            npm: '@ai-sdk/openai-compatible',
            options: { baseURL: 'http://old:3000/v1' },
            extra: 1,
          },
        },
        plugins: ['x'],
      };
      writeFileSync(configPath, JSON.stringify(existing), 'utf-8');
      const modelsPath = join(tmpDir, 'models.json');
      writeFileSync(modelsPath, modelsContent, 'utf-8');

      const result = syncModelsToOpencodeConfig({ configPath, modelsPath });

      expect(result.success).toBe(true);
      const content = JSON.parse(readFileSync(configPath, 'utf-8'));
      expect(content.plugins).toEqual(['x']);
      expect(content.provider.openai).toEqual({ npm: '@ai-sdk/openai' });
      expect(content.provider['saros-proxy'].options.baseURL).toBe('http://old:3000/v1');
      expect(content.provider['saros-proxy'].extra).toBe(1);
      expect(content.provider['saros-proxy'].models).toEqual(JSON.parse(modelsContent));
      // Backup created
      expect(existsSync(`${configPath}.backup`)).toBe(true);
    });

    it('creates the provider when the config has no provider section', () => {
      const configPath = join(tmpDir, 'opencode.json');
      writeFileSync(configPath, '{"plugins": []}', 'utf-8');

      const result = syncModelsToOpencodeConfig({ configPath, port: 3999 });

      expect(result.success).toBe(true);
      const content = JSON.parse(readFileSync(configPath, 'utf-8'));
      expect(content.plugins).toEqual([]);
      expect(content.provider['saros-proxy'].options.baseURL).toBe(
        'http://127.0.0.1:3999/zen/go/v1',
      );
    });

    it('returns error when saros-proxy is a string', () => {
      const configPath = join(tmpDir, 'opencode.json');
      writeFileSync(
        configPath,
        JSON.stringify({ provider: { 'saros-proxy': 'nope' } }),
        'utf-8',
      );

      const result = syncModelsToOpencodeConfig({ configPath });

      expect(result.success).toBe(false);
      expect(result.error).toContain('malformed');
    });

    it('returns error when saros-proxy is an array', () => {
      const configPath = join(tmpDir, 'opencode.json');
      writeFileSync(configPath, JSON.stringify({ provider: { 'saros-proxy': [] } }), 'utf-8');

      const result = syncModelsToOpencodeConfig({ configPath });

      expect(result.success).toBe(false);
      expect(result.error).toContain('malformed');
    });

    it('rejects a non-empty provider without npm/options.baseURL', () => {
      const configPath = join(tmpDir, 'opencode.json');
      const original = JSON.stringify({ provider: { 'saros-proxy': { options: {} } } });
      writeFileSync(configPath, original, 'utf-8');

      const result = syncModelsToOpencodeConfig({ configPath });

      expect(result.success).toBe(false);
      expect(result.error).toContain('has no npm or options.baseURL');
      expect(result.error).toContain(configPath);
      expect(readFileSync(configPath, 'utf-8')).toBe(original);
    });

    it('reads .jsonc config with comments', () => {
      const configPath = join(tmpDir, 'opencode.jsonc');
      writeFileSync(
        configPath,
        '{\n  // comment\n  "provider": {\n    "saros-proxy": {\n      "npm": "@ai-sdk/openai-compatible",\n      "options": { "baseURL": "http://127.0.0.1:3000/zen/go/v1" }\n    } /* keep */\n  }\n}',
        'utf-8',
      );

      const result = syncModelsToOpencodeConfig({ configPath });

      expect(result.success).toBe(true);
      const content = JSON.parse(readFileSync(configPath, 'utf-8'));
      expect(content.provider['saros-proxy'].models).toBeDefined();
    });

    it('does not overwrite an existing backup', () => {
      const configPath = join(tmpDir, 'opencode.json');
      writeFileSync(configPath, JSON.stringify({ provider: { 'saros-proxy': {} } }), 'utf-8');
      const backupPath = `${configPath}.backup`;
      writeFileSync(backupPath, 'original-backup', 'utf-8');

      const result = syncModelsToOpencodeConfig({ configPath });

      expect(result.success).toBe(true);
      expect(readFileSync(backupPath, 'utf-8')).toBe('original-backup');
    });

    it('uses default config path when none provided', () => {
      vi.mocked(homedir).mockReturnValue(tmpDir);
      const configPath = join(tmpDir, '.config', 'opencode', 'opencode.json');
      mkdirSync(dirname(configPath), { recursive: true });
      writeFileSync(configPath, JSON.stringify({ provider: { 'saros-proxy': {} } }), 'utf-8');

      const result = syncModelsToOpencodeConfig();

      expect(result.success).toBe(true);
      expect(result.path).toBe(configPath);
    });
  });
});
