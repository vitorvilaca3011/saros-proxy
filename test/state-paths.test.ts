/**
 * state-paths.test.ts — State files share the OS-native saros directory.
 *
 * harnesses.json and probe-cache.json used to be hardcoded under
 * `~/.config/saros`, while config.yaml/daemon.log/daemon.pid resolve through
 * getSarosDir() (`%LOCALAPPDATA%\saros` on Windows, `$XDG_CONFIG_HOME/saros`
 * elsewhere). On Windows — and on Linux with XDG_CONFIG_HOME set — the two
 * files landed in a different directory from the rest of the installation;
 * the daemon pid file had the same bug and was fixed the same way.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { snapshotEnv, restoreEnv, type EnvSnapshot } from './env-isolation.js';

const mockHomeRef = vi.hoisted(() => ({ current: '' }));
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, homedir: () => mockHomeRef.current };
});

import { getHarnessSettingsPath } from '../src/cli/harness-sync.js';
import { getModelsJsonPath } from '../src/cli/opencode-config.js';
import { getProbeCachePath } from '../src/probe-cache.js';

const originalPlatform = process.platform;

function withPlatform(platform: NodeJS.Platform, body: () => void): void {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  try {
    body();
  } finally {
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
  }
}

describe('state file paths', () => {
  let home: string;
  let env: EnvSnapshot;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'saros-state-paths-'));
    mockHomeRef.current = home;
    env = snapshotEnv();
  });

  afterEach(() => {
    restoreEnv(env);
    mockHomeRef.current = '';
    rmSync(home, { recursive: true, force: true });
  });

  it('resolves under XDG_CONFIG_HOME on Linux and macOS', () => {
    for (const platform of ['linux', 'darwin'] as const) {
      withPlatform(platform, () => {
        const xdg = join(home, 'xdg');
        process.env.XDG_CONFIG_HOME = xdg;
        expect(getHarnessSettingsPath()).toBe(join(xdg, 'saros', 'harnesses.json'));
        expect(getProbeCachePath()).toBe(join(xdg, 'saros', 'probe-cache.json'));
        expect(getModelsJsonPath()).toBe(join(xdg, 'saros', 'models.json'));
      });
    }
  });

  it('resolves under LOCALAPPDATA on Windows', () => {
    withPlatform('win32', () => {
      const localAppData = join(home, 'AppData', 'Local');
      process.env.LOCALAPPDATA = localAppData;
      expect(getHarnessSettingsPath()).toBe(join(localAppData, 'saros', 'harnesses.json'));
      expect(getProbeCachePath()).toBe(join(localAppData, 'saros', 'probe-cache.json'));
      expect(getModelsJsonPath()).toBe(join(localAppData, 'saros', 'models.json'));
    });
  });

  it('falls back to the legacy shape when no home is determinable', () => {
    withPlatform('linux', () => {
      mockHomeRef.current = '';
      expect(getHarnessSettingsPath()).toBe(join('', '.config', 'saros', 'harnesses.json'));
      expect(getProbeCachePath()).toBe(join('', '.config', 'saros', 'probe-cache.json'));
      expect(getModelsJsonPath()).toBe(join('', '.config', 'saros', 'models.json'));
    });
  });
});
