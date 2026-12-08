/**
 * cli-commands.test.ts — Integration tests for CLI subcommands.
 *
 * Tests the top-level dispatch in index.ts by mocking dependencies
 * and re-evaluating the module with different process.argv values.
 * Uses vi.resetModules() to force fresh module evaluation per test.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// Mock all dependencies of index.ts
// ---------------------------------------------------------------------------

const mockLoadConfig = vi.hoisted(() => vi.fn());
const mockSyncInAllHarnesses = vi.hoisted(() => vi.fn());
const mockConfigureHarnesses = vi.hoisted(() => vi.fn());
const mockReadHarnessSettings = vi.hoisted(() => vi.fn());
const mockWriteHarnessSettings = vi.hoisted(() => vi.fn());
const mockParseHarnessCommandArgs = vi.hoisted(() => vi.fn());
const mockUpdateHarnessSettings = vi.hoisted(() => vi.fn());
const mockGetModelsFromConfig = vi.hoisted(() => vi.fn());
const mockConfigDefaultPath = vi.hoisted(() => vi.fn(() => '/mock/config.yaml'));
const mockProbeModel = vi.hoisted(() => vi.fn());
const mockGetCachedProbe = vi.hoisted(() => vi.fn());
const mockSetCachedProbe = vi.hoisted(() => vi.fn());
const mockDaemonStart = vi.hoisted(() => vi.fn());
const mockDaemonStop = vi.hoisted(() => vi.fn());
const mockDaemonStatus = vi.hoisted(() => vi.fn());
const mockDaemonRestart = vi.hoisted(() => vi.fn());
const mockGetDaemonState = vi.hoisted(() => vi.fn());
const mockSyncModels = vi.hoisted(() => vi.fn());
const mockGetDefaultConfigPath = vi.hoisted(() => vi.fn(() => '/mock/opencode.json'));
const mockAutostartInstall = vi.hoisted(() => vi.fn());
const mockAutostartUninstall = vi.hoisted(() => vi.fn());
const mockAutostartStatus = vi.hoisted(() => vi.fn());
const mockCheckForUpdate = vi.hoisted(() => vi.fn());
const mockRunUpdateCommand = vi.hoisted(() => vi.fn());
const mockCreateProxyApp = vi.hoisted(() => vi.fn());
const mockRunProbe = vi.hoisted(() => vi.fn());
const mockParseProbeArgs = vi.hoisted(() => vi.fn());
const mockReadConfigPort = vi.hoisted(() => vi.fn());

vi.mock('../src/config.js', () => ({
  loadConfig: mockLoadConfig,
  getDefaultConfigPath: mockConfigDefaultPath,
  resolveSarosStateDir: vi.fn(() => '/mock/saros'),
}));
vi.mock('../src/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  maskKey: vi.fn(),
}));
vi.mock('../src/cli/daemon.js', () => ({
  daemonStart: mockDaemonStart,
  daemonStop: mockDaemonStop,
  daemonStatus: mockDaemonStatus,
  daemonRestart: mockDaemonRestart,
  getDaemonState: mockGetDaemonState,
}));
vi.mock('../src/cli/opencode-config.js', () => ({
  syncModelsToOpencodeConfig: mockSyncModels,
  getDefaultOpencodeConfigPath: mockGetDefaultConfigPath,
  hasOpencodeEndpoint: vi.fn(() => true),
  stripJsoncComments: vi.fn((text: string) => text),
}));
vi.mock('../src/cli/autostart.js', () => ({
  autostartInstall: mockAutostartInstall,
  autostartUninstall: mockAutostartUninstall,
  autostartStatus: mockAutostartStatus,
}));
vi.mock('../src/cli/update-check.js', () => ({
  checkForUpdate: mockCheckForUpdate,
  compareVersions: vi.fn(),
  fetchLatestVersion: vi.fn(),
  isValidVersion: vi.fn(() => true),
}));
vi.mock('../src/cli/update.js', () => ({
  runUpdateCommand: mockRunUpdateCommand,
}));
vi.mock('../src/models-sync.js', () => ({
  getModelsFromOpencodeConfig: mockGetModelsFromConfig,
}));
vi.mock('../src/cli/harness-sync.js', () => ({
  syncModelsInAllHarnesses: mockSyncInAllHarnesses,
  configureHarnesses: mockConfigureHarnesses,
  readHarnessSettings: mockReadHarnessSettings,
  writeHarnessSettings: mockWriteHarnessSettings,
  parseHarnessCommandArgs: mockParseHarnessCommandArgs,
  updateHarnessSettings: mockUpdateHarnessSettings,
}));
vi.mock('../src/model-probe.js', () => ({
  probeModel: mockProbeModel,
}));
vi.mock('../src/probe-cache.js', () => ({
  getCachedProbe: mockGetCachedProbe,
  setCachedProbe: mockSetCachedProbe,
}));
vi.mock('../src/cli/harness-probe.js', () => ({
  runProbe: mockRunProbe,
  parseProbeArgs: mockParseProbeArgs,
  readConfigPort: mockReadConfigPort,
}));
vi.mock('../src/proxy.js', () => ({
  createProxyApp: mockCreateProxyApp,
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function mockProcessExit() {
  return vi.spyOn(process, 'exit').mockImplementation((code?: number | string | null): never => {
    throw new Error(`process.exit(${code})`);
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('printHelp', () => {
  it('is exported and prints help text', async () => {
    const { printHelp } = await import('../src/cli/help.js');
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    printHelp();
    expect(logSpy).toHaveBeenCalled();
    const output = logSpy.mock.calls[0][0] as string;
    expect(output).toContain('Usage:');
  });

  it('announces sync-models and names sync-upstream as its alias', async () => {
    const { printHelp } = await import('../src/cli/help.js');
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    printHelp();
    const output = logSpy.mock.calls[0][0] as string;
    expect(output).toMatch(/\n\s+sync-models\s/);
    expect(output).toMatch(/\n\s+sync-upstream\s+Deprecated alias for sync-models/);
  });
});

describe('CLI: help subcommand', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('prints help and exits 0', async () => {
    process.argv = ['node', 'saros-proxy', 'help'];
    vi.resetModules();
    mockProcessExit();
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    // Top-level module code runs — should print help and exit(0)
    await expect(import('../src/index.js')).rejects.toThrow('process.exit(0)');

    expect(logSpy).toHaveBeenCalled();
    const output = logSpy.mock.calls[0][0] as string;
    expect(output).toContain('Usage:');
  });

  it('--help also prints help and exits 0', async () => {
    process.argv = ['node', 'saros-proxy', '--help'];
    vi.resetModules();
    mockProcessExit();
    vi.spyOn(console, 'log').mockImplementation(() => {});

    await expect(import('../src/index.js')).rejects.toThrow('process.exit(0)');
  });

  it('-h also prints help and exits 0', async () => {
    process.argv = ['node', 'saros-proxy', '-h'];
    vi.resetModules();
    mockProcessExit();
    vi.spyOn(console, 'log').mockImplementation(() => {});

    await expect(import('../src/index.js')).rejects.toThrow('process.exit(0)');
  });
});

describe('CLI: sync-models subcommand', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('with config that fails to load — exits 1', async () => {
    process.argv = ['node', 'saros-proxy', 'sync-models'];
    vi.resetModules();
    mockLoadConfig.mockImplementation(() => { throw new Error('Config parse error'); });
    mockProcessExit();
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(import('../src/index.js')).rejects.toThrow('process.exit(1)');
  });

  it('dispatches to the harness sync without a deprecation note', async () => {
    process.argv = ['node', 'saros-proxy', 'sync-models'];
    vi.resetModules();
    mockLoadConfig.mockReturnValue({});
    mockSyncInAllHarnesses.mockResolvedValue([
      { harness: 'opencode', result: { success: true, path: '/mock/opencode.json' } },
    ]);
    mockProcessExit();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(import('../src/index.js')).rejects.toThrow('process.exit(0)');
    expect(mockSyncInAllHarnesses).toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('keeps sync-upstream as an alias that names its replacement and still syncs', async () => {
    process.argv = ['node', 'saros-proxy', 'sync-upstream'];
    vi.resetModules();
    mockLoadConfig.mockReturnValue({});
    mockSyncInAllHarnesses.mockResolvedValue([
      { harness: 'opencode', result: { success: true, path: '/mock/opencode.json' } },
    ]);
    mockProcessExit();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(import('../src/index.js')).rejects.toThrow('process.exit(0)');
    expect(errorSpy).toHaveBeenCalledWith('sync-upstream was renamed to sync-models');
    expect(mockSyncInAllHarnesses).toHaveBeenCalled();
  });

  it('exits 1 when any harness fails to sync', async () => {
    process.argv = ['node', 'saros-proxy', 'sync-models'];
    vi.resetModules();
    mockLoadConfig.mockReturnValue({});
    mockSyncInAllHarnesses.mockResolvedValue([
      { harness: 'opencode', result: { success: true, path: '/mock/opencode.json' } },
      { harness: 'omp', result: { success: false, error: 'invalid YAML' } },
    ]);
    mockProcessExit();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(import('../src/index.js')).rejects.toThrow('process.exit(1)');
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('omp: invalid YAML'));
  });

  it('exits 1 when no harness is enabled', async () => {
    process.argv = ['node', 'saros-proxy', 'sync-models'];
    vi.resetModules();
    mockLoadConfig.mockReturnValue({});
    mockSyncInAllHarnesses.mockResolvedValue([]);
    mockProcessExit();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(import('../src/index.js')).rejects.toThrow('process.exit(1)');
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('No harnesses enabled'));
  });
});

describe('CLI: probe subcommand', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    mockParseProbeArgs.mockReturnValue({ modelsOnly: false, listOnly: false, help: false });
  });

  it('delegates to runProbe with the configured port', async () => {
    process.argv = ['node', 'saros-proxy', 'probe'];
    vi.resetModules();
    mockLoadConfig.mockReturnValue({ port: 4000 });
    mockRunProbe.mockResolvedValue(0);
    mockProcessExit();
    vi.spyOn(console, 'log').mockImplementation(() => {});

    await expect(import('../src/index.js')).rejects.toThrow('process.exit(0)');
    expect(mockRunProbe).toHaveBeenCalledWith({
      config: { port: 4000 },
      modelsOnly: false,
      listOnly: false,
      modelOverride: undefined,
    });
  });

  it('prefers an explicit --port over the configured port', async () => {
    process.argv = ['node', 'saros-proxy', 'probe', '--port', '4500'];
    vi.resetModules();
    mockLoadConfig.mockReturnValue({ port: 3000 });
    mockParseProbeArgs.mockReturnValue({ modelsOnly: false, listOnly: false, help: false, portValue: 4500 });
    mockRunProbe.mockResolvedValue(0);
    mockProcessExit();
    vi.spyOn(console, 'log').mockImplementation(() => {});

    await expect(import('../src/index.js')).rejects.toThrow('process.exit(0)');
    expect(mockRunProbe).toHaveBeenCalledWith({
      config: { port: 4500 },
      modelsOnly: false,
      listOnly: false,
      modelOverride: undefined,
    });
  });

  it('prefers an explicit --port over the YAML fallback when loadConfig fails', async () => {
    process.argv = ['node', 'saros-proxy', 'probe', '--port', '4500'];
    vi.resetModules();
    mockLoadConfig.mockImplementation(() => {
      throw new Error('no config');
    });
    mockReadConfigPort.mockReturnValue(3000);
    mockParseProbeArgs.mockReturnValue({ modelsOnly: false, listOnly: false, help: false, portValue: 4500 });
    mockRunProbe.mockResolvedValue(0);
    mockProcessExit();
    vi.spyOn(console, 'log').mockImplementation(() => {});

    await expect(import('../src/index.js')).rejects.toThrow('process.exit(0)');
    expect(mockRunProbe).toHaveBeenCalledWith({
      config: { port: 4500 },
      modelsOnly: false,
      listOnly: false,
      modelOverride: undefined,
    });
  });

  it('reads the port from the YAML when loadConfig fails on keys', async () => {
    process.argv = ['node', 'saros-proxy', 'probe'];
    vi.resetModules();
    mockLoadConfig.mockImplementation(() => {
      throw new Error('No valid API keys configured');
    });
    mockReadConfigPort.mockReturnValue(4500);
    mockRunProbe.mockResolvedValue(0);
    mockProcessExit();
    vi.spyOn(console, 'log').mockImplementation(() => {});

    await expect(import('../src/index.js')).rejects.toThrow('process.exit(0)');
    expect(mockRunProbe).toHaveBeenCalledWith({
      config: { port: 4500 },
      modelsOnly: false,
      listOnly: false,
      modelOverride: undefined,
    });
  });

  it('falls back to the default port only when the YAML has none', async () => {
    process.argv = ['node', 'saros-proxy', 'probe', '--models', 'fake-model-a'];
    vi.resetModules();
    mockLoadConfig.mockImplementation(() => {
      throw new Error('no config');
    });
    mockReadConfigPort.mockReturnValue(undefined);
    mockParseProbeArgs.mockReturnValue({ modelsOnly: true, listOnly: false, help: false, model: 'fake-model-a' });
    mockRunProbe.mockResolvedValue(0);
    mockProcessExit();
    vi.spyOn(console, 'log').mockImplementation(() => {});

    await expect(import('../src/index.js')).rejects.toThrow('process.exit(0)');
    expect(mockRunProbe).toHaveBeenCalledWith({
      config: { port: 3000 },
      modelsOnly: true,
      listOnly: false,
      modelOverride: 'fake-model-a',
    });
  });

  it('passes --list through to runProbe', async () => {
    process.argv = ['node', 'saros-proxy', 'probe', '--list'];
    vi.resetModules();
    mockLoadConfig.mockReturnValue({ port: 4000 });
    mockParseProbeArgs.mockReturnValue({ modelsOnly: false, listOnly: true, help: false });
    mockRunProbe.mockResolvedValue(0);
    mockProcessExit();
    vi.spyOn(console, 'log').mockImplementation(() => {});

    await expect(import('../src/index.js')).rejects.toThrow('process.exit(0)');
    expect(mockRunProbe).toHaveBeenCalledWith({
      config: { port: 4000 },
      modelsOnly: false,
      listOnly: true,
      modelOverride: undefined,
    });
  });

  it('prints help and exits 0 without probing on --help', async () => {
    process.argv = ['node', 'saros-proxy', 'probe', '--help'];
    vi.resetModules();
    mockParseProbeArgs.mockReturnValue({ modelsOnly: false, help: true });
    mockProcessExit();
    vi.spyOn(console, 'log').mockImplementation(() => {});

    await expect(import('../src/index.js')).rejects.toThrow('process.exit(0)');
    expect(mockRunProbe).not.toHaveBeenCalled();
  });

  it('exits 1 on a parser error without probing', async () => {
    process.argv = ['node', 'saros-proxy', 'probe', '--bogus'];
    vi.resetModules();
    mockParseProbeArgs.mockReturnValue({ modelsOnly: false, help: false, error: 'unknown flag: --bogus' });
    mockProcessExit();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(import('../src/index.js')).rejects.toThrow('process.exit(1)');
    expect(mockRunProbe).not.toHaveBeenCalled();
  });

  it('propagates the exit code from runProbe', async () => {
    process.argv = ['node', 'saros-proxy', 'probe'];
    vi.resetModules();
    mockLoadConfig.mockReturnValue({ port: 3000 });
    mockRunProbe.mockResolvedValue(1);
    mockProcessExit();
    vi.spyOn(console, 'log').mockImplementation(() => {});

    await expect(import('../src/index.js')).rejects.toThrow('process.exit(1)');
  });
});

describe('CLI: probe-models subcommand', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('with no models in opencode.json — exits 1 with message', async () => {
    process.argv = ['node', 'saros-proxy', 'probe-models'];
    vi.resetModules();
    mockLoadConfig.mockReturnValue({});
    mockGetModelsFromConfig.mockReturnValue([]);
    mockProcessExit();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(import('../src/index.js')).rejects.toThrow('process.exit(1)');
    expect(errorSpy).toHaveBeenCalledWith(expect.stringMatching(/No models found/i));
  });

  it('with model ID not in opencode.json — exits 1', async () => {
    process.argv = ['node', 'saros-proxy', 'probe-models', 'nonexistent-model'];
    vi.resetModules();
    mockLoadConfig.mockReturnValue({});
    mockGetModelsFromConfig.mockReturnValue(['real-model']);
    mockProcessExit();
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(import('../src/index.js')).rejects.toThrow('process.exit(1)');
  });
});

describe('CLI: restart subcommand', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('restart with no args — calls daemonRestart with undefined, undefined', async () => {
    process.argv = ['node', 'saros-proxy', 'restart'];
    vi.resetModules();
    mockDaemonRestart.mockImplementation(() => { throw new Error('process.exit(0)'); });
    mockProcessExit();

    await expect(import('../src/index.js')).rejects.toThrow('process.exit(0)');
    expect(mockDaemonRestart).toHaveBeenCalledWith(undefined, undefined);
  });

  it('restart with --port and --config — passes parsed args', async () => {
    process.argv = ['node', 'saros-proxy', 'restart', '--port', '4000', '--config', 'my.yaml'];
    vi.resetModules();
    mockDaemonRestart.mockImplementation(() => { throw new Error('process.exit(0)'); });
    mockProcessExit();

    await expect(import('../src/index.js')).rejects.toThrow('process.exit(0)');
    expect(mockDaemonRestart).toHaveBeenCalledWith(4000, 'my.yaml');
  });
});

describe('CLI: update subcommand', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mockRunUpdateCommand.mockReset();
  });

  it('dispatches to runUpdateCommand with the flags and exits with its code', async () => {
    process.argv = ['node', 'saros-proxy', 'update', '--check', '--yes'];
    vi.resetModules();
    mockRunUpdateCommand.mockResolvedValue(7);
    mockProcessExit();

    await expect(import('../src/index.js')).rejects.toThrow('process.exit(7)');
    expect(mockRunUpdateCommand).toHaveBeenCalledWith(['--check', '--yes']);
  });
});

describe('CLI: configharness subcommand', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('with no args — lists the current selection and exits 0', async () => {
    process.argv = ['node', 'saros-proxy', 'configharness'];
    vi.resetModules();
    mockReadHarnessSettings.mockReturnValue(['omp', 'pi']);
    mockProcessExit();
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await expect(import('../src/index.js')).rejects.toThrow('process.exit(0)');
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Enabled harnesses: omp, pi'));
  });

  it('adds harnesses, configures them and prints the new selection — exits 0', async () => {
    process.argv = ['node', 'saros-proxy', 'configharness', 'omp', 'pi'];
    vi.resetModules();
    mockParseHarnessCommandArgs.mockReturnValue({
      add: ['omp', 'pi'],
      remove: [],
      clear: false,
      errors: [],
    });
    mockUpdateHarnessSettings.mockReturnValue(['omp', 'pi']);
    mockLoadConfig.mockReturnValue({ port: 3999 });
    mockConfigureHarnesses.mockResolvedValue([
      { harness: 'omp', result: { success: true, path: '/mock/omp.yml' } },
      { harness: 'pi', result: { success: true, path: '/mock/pi.json' } },
    ]);
    mockProcessExit();
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await expect(import('../src/index.js')).rejects.toThrow('process.exit(0)');
    expect(mockParseHarnessCommandArgs).toHaveBeenCalledWith(['omp', 'pi']);
    expect(mockUpdateHarnessSettings).toHaveBeenCalledWith({
      add: ['omp', 'pi'],
      remove: [],
      clear: false,
    });
    expect(mockConfigureHarnesses).toHaveBeenCalledWith(['omp', 'pi'], 3999);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Enabled harnesses: omp, pi'));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('✓ omp configured at /mock/omp.yml'));
  });

  it('exits 1 naming the harness that could not be configured', async () => {
    process.argv = ['node', 'saros-proxy', 'configharness', 'dsh'];
    vi.resetModules();
    mockParseHarnessCommandArgs.mockReturnValue({
      add: ['dsh'],
      remove: [],
      clear: false,
      errors: [],
    });
    mockUpdateHarnessSettings.mockReturnValue(['dsh']);
    mockLoadConfig.mockReturnValue({ port: 3000 });
    mockConfigureHarnesses.mockResolvedValue([
      { harness: 'dsh', result: { success: false, error: 'dsh provider has no baseUrl' } },
    ]);
    mockProcessExit();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(import('../src/index.js')).rejects.toThrow('process.exit(1)');
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('✗ dsh: dsh provider has no baseUrl'));
  });

  it('removes a harness via --remove — exits 0', async () => {
    process.argv = ['node', 'saros-proxy', 'configharness', '--remove', 'pi'];
    vi.resetModules();
    mockParseHarnessCommandArgs.mockReturnValue({
      add: [],
      remove: ['pi'],
      clear: false,
      errors: [],
    });
    mockUpdateHarnessSettings.mockReturnValue(['omp']);
    mockProcessExit();
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await expect(import('../src/index.js')).rejects.toThrow('process.exit(0)');
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Enabled harnesses: omp'));
  });

  it('clears the selection via --clear — exits 0', async () => {
    process.argv = ['node', 'saros-proxy', 'configharness', '--clear'];
    vi.resetModules();
    mockParseHarnessCommandArgs.mockReturnValue({
      add: [],
      remove: [],
      clear: true,
      errors: [],
    });
    mockUpdateHarnessSettings.mockReturnValue([]);
    mockProcessExit();
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await expect(import('../src/index.js')).rejects.toThrow('process.exit(0)');
    expect(mockUpdateHarnessSettings).toHaveBeenCalledWith({ add: [], remove: [], clear: true });
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('(none)'));
  });

  it('exits 1 on an unknown harness name', async () => {
    process.argv = ['node', 'saros-proxy', 'configharness', 'bogus'];
    vi.resetModules();
    mockParseHarnessCommandArgs.mockReturnValue({
      add: [],
      remove: [],
      clear: false,
      errors: ['bogus'],
    });
    mockProcessExit();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mockUpdateHarnessSettings.mockClear();

    await expect(import('../src/index.js')).rejects.toThrow('process.exit(1)');
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Unknown harness'));
    expect(mockUpdateHarnessSettings).not.toHaveBeenCalled();
  });

  it('exits 1 when --clear is combined with harness names', async () => {
    process.argv = ['node', 'saros-proxy', 'configharness', '--clear', 'omp'];
    vi.resetModules();
    mockParseHarnessCommandArgs.mockReturnValue({
      add: ['omp'],
      remove: [],
      clear: true,
      errors: [],
    });
    mockProcessExit();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(import('../src/index.js')).rejects.toThrow('process.exit(1)');
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('--clear'));
  });

  it('exits 1 when --remove has no names after it', async () => {
    process.argv = ['node', 'saros-proxy', 'configharness', '--remove'];
    vi.resetModules();
    mockParseHarnessCommandArgs.mockReturnValue({
      add: [],
      remove: [],
      clear: false,
      errors: [],
    });
    mockProcessExit();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(import('../src/index.js')).rejects.toThrow('process.exit(1)');
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('--remove'));
  });
});

describe('CLI: bare invocation (overview)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('prints the overview and exits 0 without starting a server', async () => {
    process.argv = ['node', 'saros-proxy'];
    vi.resetModules();
    mockGetDaemonState.mockResolvedValue({
      running: true,
      pid: '1234',
      port: 3000,
      stalePid: false,
      health: { status: 'ok', enabledCount: 2, keyCount: 2 },
    });
    mockLoadConfig.mockReturnValue({
      keys: [{ label: 'github', key: 'sk-abcdefghijklmnopqrstuvwxyz123456' }],
    } as any);
    mockReadHarnessSettings.mockReturnValue(['omp', 'pi']);
    mockProcessExit();
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await expect(import('../src/index.js')).rejects.toThrow('process.exit(0)');
    const output = logSpy.mock.calls.map((c) => c[0] as string).join('\n');
    expect(output).toContain('saros-proxy');
    expect(output).toContain('✓ running');
    expect(output).toContain('Harnesses: omp, pi');
    expect(output).toContain('API keys:');
    expect(mockGetDaemonState).toHaveBeenCalled();
  });

  it('shows a provider tag and handles a pid-less daemon with no harnesses', async () => {
    process.argv = ['node', 'saros-proxy'];
    vi.resetModules();
    mockGetDaemonState.mockResolvedValue({
      running: true,
      pid: null, // running but no pid recorded
      port: 3000,
      stalePid: false,
      health: { status: 'ok' },
    });
    mockLoadConfig.mockReturnValue({
      keys: [
        { label: 'cc', key: 'user_abc', provider: 'commandcode' },
      ],
    } as any);
    mockReadHarnessSettings.mockReturnValue([]); // no harnesses enabled
    mockProcessExit();
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await expect(import('../src/index.js')).rejects.toThrow('process.exit(0)');
    const output = logSpy.mock.calls.map((c) => c[0] as string).join('\n');
    expect(output).toContain('✓ running');
    expect(output).toContain('Harnesses: (none)');
    expect(output).toContain('[commandcode]');
    expect(output).toContain('1 configured');
  });
  it('shows why a key is out of rotation', async () => {
    process.argv = ['node', 'saros-proxy'];
    vi.resetModules();
    mockGetDaemonState.mockResolvedValue({
      running: true,
      pid: '1234',
      port: 3000,
      stalePid: false,
      health: {
        status: 'ok',
        enabledCount: 1,
        keyCount: 2,
        keys: [
          {
            label: 'cc',
            provider: 'commandcode',
            enabled: false,
            entitled: true,
            consecutiveFailures: 1,
            disabledAt: '2026-10-28T19:00:00.000Z',
            retryAfterMs: 42_000,
            lastError: { status: 401, reason: 'auth', at: '2026-10-28T19:00:00.000Z' },
          },
        ],
      },
    });
    mockLoadConfig.mockReturnValue({
      keys: [
        { label: 'cc', key: 'user_abc', provider: 'commandcode' },
        { label: 'oc', key: 'sk-abcdef...', provider: 'opencode-go' },
      ],
    } as any);
    mockReadHarnessSettings.mockReturnValue([]);
    mockProcessExit();
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await expect(import('../src/index.js')).rejects.toThrow('process.exit(0)');
    const output = logSpy.mock.calls.map((c) => c[0] as string).join('\n');
    expect(output).toContain('disabled');
    expect(output).toContain('401');
    expect(output).toContain('auth');
    expect(output).toContain('retry in 42s');
  });

  it('shows not running when the probe finds nothing', async () => {
    process.argv = ['node', 'saros-proxy'];
    vi.resetModules();
    mockGetDaemonState.mockResolvedValue({
      running: false,
      pid: null,
      port: 3000,
      stalePid: false,
    });
    mockLoadConfig.mockReturnValue({ keys: [] } as any);
    mockReadHarnessSettings.mockReturnValue(['opencode']);
    mockProcessExit();
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await expect(import('../src/index.js')).rejects.toThrow('process.exit(0)');
    const output = logSpy.mock.calls.map((c) => c[0] as string).join('\n');
    expect(output).toContain('✗ not running');
    expect(output).toContain('Harnesses: opencode');
  });
});
