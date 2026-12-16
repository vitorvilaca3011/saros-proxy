/**
 * cli-setup.test.ts — Comprehensive E2E tests for the CLI setup wizard.
 *
 * Covers validation functions, config generation, backup functionality,
 * smoke test (real proxy startup), and full integration with mocked stdin.
 *
 * Run: npx vitest run test/cli-setup.test.ts
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  writeFileSync,
  readFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
} from 'node:fs';
import { dirname, join, resolve as pathResolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer, type Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';

import {
  isValidPort,
  isValidApiKey,
  isValidHttpsUrl,
  isValidPositiveInt,
} from '../src/validation.js';
import {
  generateYaml,
  backupExistingConfig,
  resolveProxyEntryCommand,
  testProxy,
  setup,
  parseSetupArgs,
  parseKeysFromArgs,
  parseKeysFromFile,
  validateNonInteractiveArgs,
  type SetupConfig,
  type SetupOptions,
} from '../src/cli/setup.js';
import { decryptValue } from '../src/secrets/envelope.js';
import { loadConfig } from '../src/config.js';

// ---------------------------------------------------------------------------
// Hoisted mocks (must be at top level per Vitest)
// ---------------------------------------------------------------------------

const mockState = vi.hoisted(() => ({
  // Prompt order in setup() using @clack/prompts via ui.ts:
  //   1. text     → port
  //   2. text     → upstream
  //   3. text     → num accounts
  //   4. confirm  → paste keys mode? (n → typed keys)
  //   5. confirm  → encrypt keys (y/n)
  //   6. text     → acc 1 label
  //   7. password → acc 1 api key
  //   8. text     → acc 2 label
  //   9. password → acc 2 api key
  //  10. text     → opencode.json path (or Enter to skip)
  //  11. confirm  → configure opencode.json? (y/n)
  baseAnswers: [
    '3001',                                           // 0. port (text)
    'https://opencode.ai',                            // 1. upstream (text)
    '2',                                              // 2. num accounts (text)
    'n',                                              // 3. paste mode? → NO (confirm)
    'n',                                              // 4. encrypt? → NO (confirm)
    'main',                                           // 5. acc 1 label (text)
    'sk-valid-key-111111111111111',                   // 6. acc 1 api key (password)
    'backup',                                         // 7. acc 2 label (text)
    'sk-valid-key-222222222222222',                   // 8. acc 2 api key (password)
    '',                                               // 9. opencode path → skip (text, empty)
  ],
  answers: [] as string[],
  idx: 0,
}));

vi.mock('@clack/prompts', () => {
  const nextAnswer = () => {
    const ans = mockState.answers[mockState.idx];
    mockState.idx++;
    return ans;
  };

  return {
    text: vi.fn(() => Promise.resolve(nextAnswer())),
    confirm: vi.fn(() => {
      const ans = nextAnswer();
      return Promise.resolve(ans?.toLowerCase() === 'y');
    }),
    password: vi.fn(() => Promise.resolve(nextAnswer())),
    select: vi.fn(() => Promise.resolve(nextAnswer())),
    spinner: vi.fn(() => ({
      start: vi.fn(),
      stop: vi.fn(),
      error: vi.fn(),
      message: vi.fn(),
    })),
    intro: vi.fn(),
    outro: vi.fn(),
    log: {
      step: vi.fn(),
      success: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      info: vi.fn(),
    },
    note: vi.fn(),
    isCancel: vi.fn(() => false),
  };
});

vi.mock('../src/cli/opencode-config.js', () => ({
  getDefaultOpencodeConfigPath: vi.fn(() => '/nonexistent/path/opencode.json'),
  updateOpencodeConfig: vi.fn((port: number, options?: { configPath?: string }) => {
    const path = options?.configPath;
    if (path) {
      return { success: true, path, created: false };
    }
    return { success: false };
  }),
  generateManualConfigSnippet: vi.fn(() => '{"provider":{}}'),
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Create a temporary directory for test isolation. */
function createTempDir(): string {
  return mkdtempSync(`${tmpdir()}${sep}cli-setup-test-`);
}

/** Recursively remove a temporary directory with retry logic for Windows. */
async function removeTempDir(dir: string): Promise<void> {
  if (!existsSync(dir)) return;

  const maxRetries = 5;
  const retryDelay = 500;

  for (let i = 0; i < maxRetries; i++) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay });
      return;
    } catch (err: unknown) {
      if (i === maxRetries - 1) {
        // Last retry failed — log but don't throw (CI cleanup will handle it)
        console.warn(`Failed to remove temp dir ${dir}: ${err}`);
        return;
      }
      // Wait before retrying
      await new Promise((resolve) => setTimeout(resolve, retryDelay));
    }
  }
}

/** Get a random available port by binding to port 0, then releasing. */
function getRandomPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      server.close(() => resolve(port));
    });
    server.on('error', reject);
  });
}

/**
 * Kill a pid and every process below it.
 *
 * POSIX signals the whole group first because the smoke proxy leads its own
 * group; a single-process kill covers a group that is already gone. Windows
 * has no process groups, so taskkill walks the tree; its failure on a vanished
 * pid is expected and must not throw out of cleanup.
 */
function killPidTree(pid: number): void {
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/T', '/F', '/PID', String(pid)], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } catch {
      // Already gone (taskkill exits 128) or taskkill is unavailable.
    }
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Already gone: the normal path once setup exited cleanly.
    }
  }
}

/**
 * Kill the CLI process tree.
 *
 * The smoke proxy leads its own group, so this is not enough once the CLI is
 * gone; `reapSmokeProxy` covers that group.
 */
function killProcessGroup(child: ChildProcess): void {
  if (!child.pid) return;
  killPidTree(child.pid);
}

/**
 * Kill the smoke proxy's process tree recorded by testProxy, if any.
 *
 * The product spawns the proxy in its own group, so it outlives a group kill
 * of the CLI; the pid file is the only handle a harness keeps on it.
 */
function reapSmokeProxy(pidFile: string): void {
  if (!existsSync(pidFile)) return;
  const pid = Number.parseInt(readFileSync(pidFile, 'utf-8'), 10);
  if (!Number.isInteger(pid) || pid <= 0) return;
  killPidTree(pid);
}

/**
 * Interrupt the setup CLI.
 *
 * POSIX only: the end-to-end interrupt test is skipped on Windows because a
 * console Ctrl+C cannot be delivered to another process there.
 */
function interruptSetupCli(child: ChildProcess): void {
  if (!child.pid) throw new Error('setup CLI has no pid');
  process.kill(-child.pid, 'SIGINT');
}

/**
 * Accept only the exit each platform produces for an interrupted setup.
 *
 * POSIX re-raises SIGINT, so the parent sees the signal or the shell's 130.
 * Windows libuv performs TerminateProcess for SIGINT, which reports code 1.
 */
function isAcceptedInterruptExit(
  platform: NodeJS.Platform,
  exit: { code: number | null; signal: NodeJS.Signals | null },
): boolean {
  if (platform === 'win32') return exit.code === 1;
  return exit.signal === 'SIGINT' || exit.code === 130;
}

/**
 * Spawn the real setup CLI through the repo-local tsx, outside the npx cache.
 *
 * POSIX: a dedicated process group for the CLI, and SAROS_SMOKE_PID_FILE so
 * testProxy records the proxy's own group; together they let cleanup reap both
 * when an assertion failed.
 */
function spawnSetupCli(port: number, configDir: string): {
  child: ChildProcess;
  pidFile: string;
  output: () => string;
} {
  const root = pathResolve(dirname(fileURLToPath(import.meta.url)), '..');
  const detached = process.platform !== 'win32';
  const pidFile = join(configDir, 'smoke.pid');
  const child = spawn(
    process.execPath,
    [
      join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs'),
      join(root, 'src', 'cli', 'setup.ts'),
      '--non-interactive',
      '--no-encryption',
      '--keys', 'main:sk-test-setup-exit-1234567890',
      '--port', String(port),
      '--no-opencode-config',
      '--quiet',
      '--config', configDir,
    ],
    {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached,
      env: { ...process.env, SAROS_SMOKE_PID_FILE: pidFile },
    },
  );

  let output = '';
  child.stdout?.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  child.stderr?.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  return { child, pidFile, output: () => output };
}

/**
 * Wait for the CLI to exit.
 *
 * `null` means the deadline passed first, so the caller can tell "hung" apart
 * from "exited non-zero" instead of waiting on vitest's timeout.
 */
function waitForSetupExit(
  child: ChildProcess,
  deadlineMs: number,
): Promise<{ code: number | null; signal: NodeJS.Signals | null } | null> {
  return new Promise((resolveExit) => {
    const deadline = setTimeout(() => resolveExit(null), deadlineMs);
    child.once('exit', (code, signal) => {
      clearTimeout(deadline);
      resolveExit({ code, signal });
    });
  });
}

/** Wait until the CLI prints `text`; throws with the output on deadline. */
async function waitForOutput(
  run: { output: () => string },
  text: string,
  deadlineMs: number,
): Promise<void> {
  const deadline = Date.now() + deadlineMs;
  while (!run.output().includes(text)) {
    if (Date.now() >= deadline) {
      throw new Error(`setup never printed "${text}". Output:\n${run.output()}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/**
 * Wait until testProxy records the smoke proxy's pid.
 *
 * The file is written after spawn and after the signal handlers are installed,
 * so its presence proves an interrupt now reaches the cleanup path; the output
 * marker alone can appear before testProxy has even spawned the child.
 */
async function waitForPidFile(pidFile: string, deadlineMs: number): Promise<number> {
  const deadline = Date.now() + deadlineMs;
  while (!existsSync(pidFile)) {
    if (Date.now() >= deadline) throw new Error(`testProxy never recorded ${pidFile}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const pid = Number.parseInt(readFileSync(pidFile, 'utf-8'), 10);
  if (!Number.isInteger(pid) || pid <= 0) throw new Error(`invalid pid in ${pidFile}: ${pid}`);
  return pid;
}

/** Connect once: null when the port accepts, otherwise the socket error code. */
function connectError(port: number): Promise<string | null> {
  return new Promise((resolveError) => {
    const socket = connect({ host: '127.0.0.1', port });
    socket.setTimeout(1000);
    socket.once('connect', () => {
      socket.destroy();
      resolveError(null);
    });
    socket.once('error', (err: NodeJS.ErrnoException) => {
      socket.destroy();
      resolveError(err.code ?? err.message);
    });
    socket.once('timeout', () => {
      socket.destroy();
      resolveError('ETIMEDOUT');
    });
  });
}

/**
 * Require that nothing accepts TCP connections on the port for `durationMs`.
 *
 * A listener left behind binds only when tsx finishes compiling, up to a
 * couple of seconds after the setup process is gone, so a single refused
 * connect is not proof; keep probing for the whole window.
 */
async function expectNoListener(port: number, context: string, durationMs: number): Promise<void> {
  const deadline = Date.now() + durationMs;
  for (;;) {
    const error = await connectError(port);
    if (error !== 'ECONNREFUSED') {
      const detail = error === null ? 'connected' : error;
      throw new Error(`something accepts connections on 127.0.0.1:${port} ${context} (${detail})`);
    }
    if (Date.now() >= deadline) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** Write a minimal valid config.yaml into the given directory. */
function writeValidConfig(dir: string): void {
  const cfg = {
    port: 3001,
    host: '127.0.0.1',
    upstreamBaseUrl: 'https://opencode.ai',
    circuitBreakerThreshold: 3,
    circuitBreakerCooldownMs: 60_000,
    requestTimeoutMs: 30_000,
    allowedOrigins: ['http://localhost:*', 'http://127.0.0.1:*'],
    keys: [{ label: 'test', key: 'sk-test-valid-key-12345678901' }],
  };
  writeFileSync(join(dir, 'config.yaml'), stringifyYaml(cfg), 'utf-8');
}

/** Suppress console.log output during tests. */
function suppressConsole(): void {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
}

/** Restore console.log. */
function restoreConsole(): void {
  vi.restoreAllMocks();
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('CLI Setup Wizard', () => {
  // -----------------------------------------------------------------------
  // 1. Validation Functions
  // -----------------------------------------------------------------------

  describe('Validation Functions', () => {
    describe('isValidPort', () => {
      it('accepts port 1', () => {
        expect(isValidPort('1')).toBe(true);
      });

      it('accepts port 80', () => {
        expect(isValidPort('80')).toBe(true);
      });

      it('accepts port 65535', () => {
        expect(isValidPort('65535')).toBe(true);
      });

      it('rejects port 0', () => {
        expect(isValidPort('0')).toBe(false);
      });

      it('rejects port 65536', () => {
        expect(isValidPort('65536')).toBe(false);
      });

      it('rejects non-numeric input', () => {
        expect(isValidPort('abc')).toBe(false);
      });

      it('rejects empty string', () => {
        expect(isValidPort('')).toBe(false);
      });

      it('rejects negative numbers', () => {
        expect(isValidPort('-1')).toBe(false);
      });

      it('trims whitespace', () => {
        expect(isValidPort('  8080  ')).toBe(true);
      });
    });

    describe('isValidApiKey', () => {
      it('accepts valid key with sk- prefix and sufficient length', () => {
        expect(isValidApiKey('sk-' + 'a'.repeat(20))).toBe(true);
      });

      it('accepts oc_sk_ opencode keys', () => {
        expect(isValidApiKey('oc_sk_' + 'a'.repeat(20))).toBe(true);
      });

      it('accepts key exactly 20 characters total', () => {
        // sk- (3) + 17 = 20 total
        expect(isValidApiKey('sk-' + 'a'.repeat(17))).toBe(true);
      });

      it('accepts long valid key', () => {
        expect(isValidApiKey('sk-' + 'a'.repeat(50))).toBe(true);
      });

      it('rejects key without sk- prefix', () => {
        expect(isValidApiKey('ak-' + 'a'.repeat(20))).toBe(false);
      });

      it('rejects key shorter than 20 characters', () => {
        expect(isValidApiKey('sk-' + 'a'.repeat(5))).toBe(false);
      });

      it('rejects empty string', () => {
        expect(isValidApiKey('')).toBe(false);
      });

      it('rejects key with wrong case prefix', () => {
        expect(isValidApiKey('SK-' + 'a'.repeat(20))).toBe(false);
      });
    });

    describe('isValidHttpsUrl', () => {
      it('accepts valid HTTPS URL', () => {
        expect(isValidHttpsUrl('https://opencode.ai')).toBe(true);
      });

      it('accepts HTTPS URL with path', () => {
        expect(isValidHttpsUrl('https://opencode.ai/api/v1')).toBe(true);
      });

      it('accepts HTTPS URL with port', () => {
        expect(isValidHttpsUrl('https://opencode.ai:8443')).toBe(true);
      });

      it('rejects HTTP URL', () => {
        expect(isValidHttpsUrl('http://opencode.ai')).toBe(false);
      });

      it('rejects invalid URL string', () => {
        expect(isValidHttpsUrl('not-a-url')).toBe(false);
      });

      it('rejects empty string', () => {
        expect(isValidHttpsUrl('')).toBe(false);
      });

      it('rejects FTP URL', () => {
        expect(isValidHttpsUrl('ftp://opencode.ai')).toBe(false);
      });

      it('trims whitespace', () => {
        expect(isValidHttpsUrl('  https://opencode.ai  ')).toBe(true);
      });
    });

    describe('isValidPositiveInt', () => {
      it('accepts value within range', () => {
        expect(isValidPositiveInt('5', 1, 10)).toBe(true);
      });

      it('accepts min boundary', () => {
        expect(isValidPositiveInt('1', 1, 10)).toBe(true);
      });

      it('accepts max boundary', () => {
        expect(isValidPositiveInt('10', 1, 10)).toBe(true);
      });

      it('rejects value below min', () => {
        expect(isValidPositiveInt('0', 1, 10)).toBe(false);
      });

      it('rejects value above max', () => {
        expect(isValidPositiveInt('11', 1, 10)).toBe(false);
      });

      it('rejects non-numeric string', () => {
        expect(isValidPositiveInt('abc', 1, 10)).toBe(false);
      });

      it('rejects empty string', () => {
        expect(isValidPositiveInt('', 1, 10)).toBe(false);
      });

      it('rejects negative numbers', () => {
        expect(isValidPositiveInt('-5', 1, 10)).toBe(false);
      });

      it('uses default min=1, max=100', () => {
        expect(isValidPositiveInt('50')).toBe(true);
        expect(isValidPositiveInt('0')).toBe(false);
        expect(isValidPositiveInt('101')).toBe(false);
      });

      it('trims whitespace', () => {
        expect(isValidPositiveInt('  7  ', 1, 10)).toBe(true);
      });
    });
  });

  // -----------------------------------------------------------------------
  // 2. Config Generation
  // -----------------------------------------------------------------------

  describe('Config Generation', () => {
    it('generates valid YAML with all required fields', () => {
      const cfg: SetupConfig = {
        port: 3001,
        upstreamBaseUrl: 'https://opencode.ai',
        keys: [{ label: 'main', key: 'sk-valid-key-111111111111111' }],
      };

      const yaml = generateYaml(cfg);
      const parsed = parseYaml(yaml) as Record<string, unknown>;

      expect(parsed.port).toBe(3001);
      expect(parsed.host).toBe('127.0.0.1');
      expect(parsed.upstreamBaseUrl).toBe('https://opencode.ai');
      expect(parsed.circuitBreakerThreshold).toBe(3);
      expect(parsed.circuitBreakerCooldownMs).toBe(60_000);
      expect(parsed.requestTimeoutMs).toBe(30_000);
      expect(parsed.allowedOrigins).toEqual([
        'http://localhost:*',
        'http://127.0.0.1:*',
      ]);
      expect(parsed.keys).toEqual([
        { label: 'main', key: 'sk-valid-key-111111111111111', provider: 'opencode-go' },
      ]);
    });

    it('handles multiple keys', () => {
      const cfg: SetupConfig = {
        port: 4000,
        upstreamBaseUrl: 'https://example.com',
        keys: [
          { label: 'key1', key: 'sk-valid-key-111111111111111' },
          { label: 'key2', key: 'sk-valid-key-222222222222222' },
          { label: 'key3', key: 'sk-valid-key-333333333333333' },
        ],
      };

      const yaml = generateYaml(cfg);
      const parsed = parseYaml(yaml) as Record<string, unknown>;
      const keys = parsed.keys as Array<{ label: string; key: string }>;

      expect(keys).toHaveLength(3);
      expect(keys[0].label).toBe('key1');
      expect(keys[1].label).toBe('key2');
      expect(keys[2].label).toBe('key3');
      // Provider is inferred and persisted for upstream routing
      expect(keys[0].provider).toBe('opencode-go');
    });

  });

  // -----------------------------------------------------------------------
  // 3. Backup Functionality
  // -----------------------------------------------------------------------

  describe('Backup Functionality', () => {
    let tmpDir: string;

    beforeEach(() => {
      tmpDir = createTempDir();
      suppressConsole();
    });

    afterEach(async () => {
      restoreConsole();
      await removeTempDir(tmpDir);
    });

    it('creates backup when config.yaml exists', () => {
      writeFileSync(join(tmpDir, 'config.yaml'), 'port: 3000\n', 'utf-8');
      const result = backupExistingConfig(tmpDir);

      expect(result).toBe(true);
      expect(existsSync(join(tmpDir, 'config.yaml.backup'))).toBe(true);
    });

    it('returns false when no config exists', () => {
      const result = backupExistingConfig(tmpDir);

      expect(result).toBe(false);
      expect(existsSync(join(tmpDir, 'config.yaml.backup'))).toBe(false);
    });

    it('preserves original content', () => {
      const originalContent = 'port: 9999\nhost: 0.0.0.0\n';
      writeFileSync(join(tmpDir, 'config.yaml'), originalContent, 'utf-8');

      backupExistingConfig(tmpDir);

      const backupContent = readFileSync(join(tmpDir, 'config.yaml.backup'), 'utf-8');
      expect(backupContent).toBe(originalContent);
    });
  });

  // -----------------------------------------------------------------------
  // 4. Smoke Test (real proxy startup)
  // -----------------------------------------------------------------------

  describe('Proxy entry command', () => {
    let tmpDir: string;

    beforeEach(() => {
      tmpDir = createTempDir();
    });

    afterEach(async () => {
      await removeTempDir(tmpDir);
    });

    function writeFileAt(relativePath: string): string {
      const fullPath = join(tmpDir, relativePath);
      mkdirSync(dirname(fullPath), { recursive: true });
      writeFileSync(fullPath, '', 'utf-8');
      return fullPath;
    }

    it('runs src/index.ts through tsx in a checkout layout', () => {
      const srcEntry = writeFileAt(join('src', 'index.ts'));
      const tsxCli = writeFileAt(join('node_modules', 'tsx', 'dist', 'cli.mjs'));
      const configPath = join(tmpDir, 'config.yaml');

      const result = resolveProxyEntryCommand(tmpDir, 4321, configPath);

      expect(existsSync(srcEntry)).toBe(true);
      if (process.platform === 'win32') {
        expect(result.command).toBe(
          `"${process.execPath}" "${tsxCli}" "${srcEntry}" serve --port 4321 --config "${configPath}"`,
        );
        expect(result.args).toEqual([]);
        expect(result.shell).toBe(true);
        expect(result.detached).toBe(false);
      } else {
        expect(result.command).toBe(process.execPath);
        expect(result.args).toEqual([
          tsxCli, srcEntry, 'serve', '--port', '4321', '--config', configPath,
        ]);
        expect(result.shell).toBe(false);
        expect(result.detached).toBe(true);
      }
    });

    it('prefers src/index.ts when both layouts exist', () => {
      const srcEntry = writeFileAt(join('src', 'index.ts'));
      const distEntry = writeFileAt(join('dist', 'index.js'));

      const result = resolveProxyEntryCommand(tmpDir, 4321, undefined);
      const rendered = `${result.command} ${result.args.join(' ')}`;

      expect(rendered).toContain(srcEntry);
      expect(rendered).not.toContain(distEntry);
    });

    it('runs dist/index.js directly with node in a package layout', () => {
      const distEntry = writeFileAt(join('dist', 'index.js'));
      const configPath = join(tmpDir, 'config.yaml');

      const result = resolveProxyEntryCommand(tmpDir, 4321, configPath);

      expect(existsSync(distEntry)).toBe(true);
      expect(result.command).toBe(process.execPath);
      expect(result.args).toEqual([
        distEntry, 'serve', '--port', '4321', '--config', configPath,
      ]);
      expect(result.shell).toBe(false);
      expect(result.detached).toBe(process.platform !== 'win32');
      expect(result.args.join(' ')).not.toContain('tsx');
    });

    it('omits --config when no config path is given', () => {
      const distEntry = writeFileAt(join('dist', 'index.js'));

      const result = resolveProxyEntryCommand(tmpDir, 4321, undefined);

      expect(result.args).toEqual([distEntry, 'serve', '--port', '4321']);
    });

    it('throws a clear error when neither entry exists', () => {
      expect(() => resolveProxyEntryCommand(tmpDir, 4321, undefined)).toThrow(
        /entry point not found.*src\/index\.ts or dist\/index\.js/i,
      );
    });
  });

  describe('Smoke Test', () => {
    let tmpDir: string;

    beforeEach(() => {
      tmpDir = createTempDir();
      suppressConsole();
    });

    afterEach(async () => {
      restoreConsole();
      await removeTempDir(tmpDir);
    });

    it('successfully starts proxy with valid config', async () => {
      writeValidConfig(tmpDir);
      const port = await getRandomPort();

      // Allow up to 60s for tsx to compile and start
      await expect(testProxy(port, 60_000, tmpDir, undefined, join(tmpDir, 'config.yaml'))).resolves.toBeUndefined();
    }, 120_000);

    it('handles port already in use', async () => {
      writeValidConfig(tmpDir);
      const port = await getRandomPort();

      // Start a dummy server on the port to make it unavailable
      const dummyServer: Server = createServer((_req, res) => {
        res.writeHead(200);
        res.end('dummy');
      });

      await new Promise<void>((resolve) => {
        dummyServer.listen(port, '127.0.0.1', () => resolve());
      });

      try {
        // Use Promise.race to ensure test rejects even if testProxy hangs
        await expect(
          Promise.race([
            testProxy(port, 15_000, tmpDir, undefined, join(tmpDir, 'config.yaml')),
            new Promise<never>((_, reject) =>
              setTimeout(() => reject(new Error('testProxy did not reject in time')), 10_000)
            ),
          ])
        ).rejects.toThrow();
      } finally {
        await new Promise<void>((resolve) => dummyServer.close(() => resolve()));
      }
    }, 20_000);

    it('times out if proxy does not start within timeout', async () => {
      writeValidConfig(tmpDir);
      const port = await getRandomPort();

      // Very short timeout — the proxy cannot start this fast
      await expect(testProxy(port, 10, tmpDir, undefined, join(tmpDir, 'config.yaml'))).rejects.toThrow(
        'Proxy did not start within the allotted time',
      );
    }, 15_000);
  });

  // -----------------------------------------------------------------------
  // 5. Full Integration (mocked stdin)
  // -----------------------------------------------------------------------

  describe('Full Integration', () => {
    let tmpDir: string;

    beforeEach(() => {
      tmpDir = createTempDir();
      mockState.answers = [...mockState.baseAnswers];
      mockState.idx = 0;
      suppressConsole();
    });

    afterEach(async () => {
      restoreConsole();
      await removeTempDir(tmpDir);
    });

    it('runs setup wizard with mocked stdin and validates output', async () => {
      // Create an existing config.yaml to exercise the backup path
      writeFileSync(join(tmpDir, 'config.yaml'), 'port: 9999\n', 'utf-8');

      // Run the setup wizard (skip the real smoke test for speed)
      await setup(tmpDir, true);

      // --- Verify config.yaml was created ---
      const configPath = join(tmpDir, 'config.yaml');
      expect(existsSync(configPath)).toBe(true);

      // --- Verify config content ---
      const raw = readFileSync(configPath, 'utf-8');
      const parsed = parseYaml(raw) as Record<string, unknown>;

      expect(parsed.port).toBe(3001);
      expect(parsed.upstreamBaseUrl).toBe('https://opencode.ai');
      expect(parsed.host).toBe('127.0.0.1');

      const keys = parsed.keys as Array<{ label: string; key: string }>;
      expect(keys).toHaveLength(2);
      expect(keys[0].label).toBe('main');
      expect(keys[0].key).toBe('sk-valid-key-111111111111111');
      expect(keys[1].label).toBe('backup');
      expect(keys[1].key).toBe('sk-valid-key-222222222222222');

      // --- Verify backup was created from pre-existing config ---
      const backupPath = join(tmpDir, 'config.yaml.backup');
      expect(existsSync(backupPath)).toBe(true);
      const backupContent = readFileSync(backupPath, 'utf-8');
      expect(backupContent).toBe('port: 9999\n');
    });

    it('creates config.yaml when no prior config exists', async () => {
      // No pre-existing config.yaml in tmpDir
      expect(existsSync(join(tmpDir, 'config.yaml'))).toBe(false);

      await setup(tmpDir, true);

      // Config should now exist
      const configPath = join(tmpDir, 'config.yaml');
      expect(existsSync(configPath)).toBe(true);

      // No backup should exist since there was no prior config
      expect(existsSync(join(tmpDir, 'config.yaml.backup'))).toBe(false);
    });

    it('configures opencode.json when path is provided', async () => {
      const opencodePath = join(tmpDir, 'opencode.json');

      // Override answers to provide a path and confirm
      mockState.answers[10] = opencodePath;  // opencode.json path
      mockState.answers.push('y');           // confirm configure
      mockState.idx = 0;

      await setup(tmpDir, true);

      // Should complete without error
      const configPath = join(tmpDir, 'config.yaml');
      expect(existsSync(configPath)).toBe(true);
    });

    it('skips opencode.json configuration when user declines', async () => {
      const opencodePath = join(tmpDir, 'opencode.json');

      // Override answers to provide a path but decline
      mockState.answers[10] = opencodePath;  // opencode.json path
      mockState.answers.push('n');           // decline configure
      mockState.idx = 0;

      await setup(tmpDir, true);

      // Should complete without error
      const configPath = join(tmpDir, 'config.yaml');
      expect(existsSync(configPath)).toBe(true);
    });

    it('skips opencode.json when user presses Enter without path', async () => {
      // answers[9] is already '' (empty string to skip)
      mockState.idx = 0;

      await setup(tmpDir, true);

      // Should complete without error
      const configPath = join(tmpDir, 'config.yaml');
      expect(existsSync(configPath)).toBe(true);
    });
  });
});

// ---------------------------------------------------------------------------
// Non-interactive setup tests
// ---------------------------------------------------------------------------

describe('Non-interactive Setup', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'saros-ni-test-'));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('parseSetupArgs', () => {
    it('parses --non-interactive flag', () => {
      const opts = parseSetupArgs(['--non-interactive']);
      expect(opts.nonInteractive).toBe(true);
    });

    it('parses --port', () => {
      const opts = parseSetupArgs(['--non-interactive', '--port', '4000']);
      expect(opts.port).toBe(4000);
    });

    it('parses --keys', () => {
      const opts = parseSetupArgs(['--non-interactive', '--keys', 'primary:sk-xxx']);
      expect(opts.keys).toBe('primary:sk-xxx');
    });

    it('parses --keys-file', () => {
      const opts = parseSetupArgs(['--non-interactive', '--keys-file', '/path/to/keys.txt']);
      expect(opts.keysFile).toBe('/path/to/keys.txt');
    });

    it('parses --encryption-key-file', () => {
      const opts = parseSetupArgs(['--non-interactive', '--encryption-key-file', '/path/to/key.txt']);
      expect(opts.encryptionKeyFile).toBe('/path/to/key.txt');
    });

    it('parses --no-encryption', () => {
      const opts = parseSetupArgs(['--non-interactive', '--no-encryption']);
      expect(opts.noEncryption).toBe(true);
    });

    it('parses --quiet', () => {
      const opts = parseSetupArgs(['--non-interactive', '--quiet']);
      expect(opts.quiet).toBe(true);
    });
  });

  describe('parseKeysFromArgs', () => {
    it('parses single key', () => {
      const keys = parseKeysFromArgs('primary:sk-123456789012345678');
      expect(keys).toEqual([{ label: 'primary', key: 'sk-123456789012345678' }]);
    });

    it('parses multiple keys', () => {
      const keys = parseKeysFromArgs('primary:sk-xxx,secondary:sk-yyy');
      expect(keys).toHaveLength(2);
      expect(keys[0].label).toBe('primary');
      expect(keys[1].label).toBe('secondary');
    });

    it('handles key with colons (encrypted)', () => {
      const keys = parseKeysFromArgs('primary:enc:scrypt:salt:iv:ciphertext:authTag');
      expect(keys[0].key).toBe('enc:scrypt:salt:iv:ciphertext:authTag');
    });

    it('returns empty array for empty string', () => {
      const keys = parseKeysFromArgs('');
      expect(keys).toEqual([]);
    });
  });

  describe('parseKeysFromFile', () => {
    it('parses keys from file', () => {
      const keysPath = join(tmpDir, 'keys.txt');
      writeFileSync(keysPath, 'primary:sk-xxx\nsecondary:sk-yyy\n');

      const keys = parseKeysFromFile(keysPath);
      expect(keys).toHaveLength(2);
      expect(keys[0].label).toBe('primary');
      expect(keys[1].label).toBe('secondary');
    });

    it('skips comments and empty lines', () => {
      const keysPath = join(tmpDir, 'keys.txt');
      writeFileSync(keysPath, '# Comment\n\nprimary:sk-xxx\n\n# Another comment\n');

      const keys = parseKeysFromFile(keysPath);
      expect(keys).toHaveLength(1);
    });
  });

  describe('validateNonInteractiveArgs', () => {
    it('requires --keys or --keys-file', () => {
      const errors = validateNonInteractiveArgs({ nonInteractive: true });
      expect(errors.some((e) => e.field === 'keys')).toBe(true);
    });

    it('requires encryption or --no-encryption', () => {
      const errors = validateNonInteractiveArgs({
        nonInteractive: true,
        keys: 'primary:sk-123456789012345678',
      });
      expect(errors.some((e) => e.field === 'encryption')).toBe(true);
    });

    it('rejects both --encryption-key and --no-encryption', () => {
      const errors = validateNonInteractiveArgs({
        nonInteractive: true,
        keys: 'primary:sk-123456789012345678',
        encryptionKey: 'my-key-12345678',
        noEncryption: true,
      });
      expect(errors.some((e) => e.field === 'encryption')).toBe(true);
    });

    it('validates port', () => {
      const errors = validateNonInteractiveArgs({
        nonInteractive: true,
        keys: 'primary:sk-123456789012345678',
        noEncryption: true,
        port: 99999,
      });
      expect(errors).toHaveLength(1);
      expect(errors[0].field).toBe('port');
    });

    it('validates upstream URL', () => {
      const errors = validateNonInteractiveArgs({
        nonInteractive: true,
        keys: 'primary:sk-123456789012345678',
        noEncryption: true,
        upstream: 'http://insecure.com',
      });
      expect(errors).toHaveLength(1);
      expect(errors[0].field).toBe('upstream');
    });

    it('validates encryption key length', () => {
      const errors = validateNonInteractiveArgs({
        nonInteractive: true,
        keys: 'primary:sk-123456789012345678',
        encryptionKey: 'short',
      });
      expect(errors).toHaveLength(1);
      expect(errors[0].field).toBe('encryptionKey');
    });

    it('passes with valid args', () => {
      const errors = validateNonInteractiveArgs({
        nonInteractive: true,
        keys: 'primary:sk-123456789012345678',
        noEncryption: true,
      });
      expect(errors).toHaveLength(0);
    });
  });

  describe('interrupt exit contract', () => {
    it('POSIX accepts the re-raised SIGINT and code 130', () => {
      expect(isAcceptedInterruptExit('linux', { code: null, signal: 'SIGINT' })).toBe(true);
      expect(isAcceptedInterruptExit('linux', { code: 130, signal: null })).toBe(true);
      expect(isAcceptedInterruptExit('linux', { code: 1, signal: null })).toBe(false);
      expect(isAcceptedInterruptExit('linux', { code: 0, signal: null })).toBe(false);
    });

    it('win32 accepts only code 1 from the libuv TerminateProcess emulation', () => {
      expect(isAcceptedInterruptExit('win32', { code: 1, signal: null })).toBe(true);
      expect(isAcceptedInterruptExit('win32', { code: null, signal: 'SIGINT' })).toBe(false);
      expect(isAcceptedInterruptExit('win32', { code: 130, signal: null })).toBe(false);
      expect(isAcceptedInterruptExit('win32', { code: 0, signal: null })).toBe(false);
    });
  });

  describe('process exit after the smoke test', () => {
    it('exits with code 0 and leaves nothing listening', async () => {
      const port = await getRandomPort();
      const run = spawnSetupCli(port, tmpDir);

      try {
        // Real wall-clock deadline on purpose: the assertion is that the child
        // process ends, which only the platform clock can establish.
        const exit = await waitForSetupExit(run.child, 15_000);
        expect(
          exit?.code,
          `setup did not exit within 15s (code null = hung). Output:\n${run.output()}`,
        ).toBe(0);

        // A green exit alone is not enough: runSmokeTestIfEnabled downgrades a
        // failed smoke test to a warning and still exits 0.
        expect(run.output()).toContain('Smoke test passed');
        await expectNoListener(port, 'after setup exited', 300);
        expect(existsSync(join(tmpDir, 'config.yaml'))).toBe(true);
      } finally {
        killProcessGroup(run.child);
        reapSmokeProxy(run.pidFile);
        run.child.stdout?.destroy();
        run.child.stderr?.destroy();
      }
    }, 30_000);

    // Windows cannot deliver a console Ctrl+C to another process:
    // process.kill maps to TerminateProcess, the CLI signal handler never
    // runs, and its smoke proxy survives. The exit contract is covered by the
    // platform unit tests above; only this end-to-end interrupt is POSIX.
    it.skipIf(process.platform === 'win32')(
      'kills the smoke proxy when the CLI is interrupted',
      async () => {
        const port = await getRandomPort();
        const run = spawnSetupCli(port, tmpDir);

        try {
          await waitForOutput(run, 'Starting proxy smoke test', 10_000);
          await waitForPidFile(run.pidFile, 10_000);
          interruptSetupCli(run.child);

          const exit = await waitForSetupExit(run.child, 10_000);
          expect(
            exit,
            `setup did not exit after SIGINT. Output:\n${run.output()}`,
          ).not.toBeNull();

          expect(
            isAcceptedInterruptExit(process.platform, exit!),
            `unexpected exit after SIGINT: ${JSON.stringify(exit)}. Output:\n${run.output()}`,
          ).toBe(true);

          // The proxy binds only after tsx compiles, so keep probing: an
          // orphan shows up here, the re-raised signal never lets it.
          await expectNoListener(port, 'after the CLI was interrupted', 3000);
        } finally {
          killProcessGroup(run.child);
          reapSmokeProxy(run.pidFile);
          run.child.stdout?.destroy();
          run.child.stderr?.destroy();
        }
      },
      30_000,
    );
  });

  describe('encryption', () => {
    it('writes the enc:v1 envelope and documents SAROS_PASSPHRASE', async () => {
      const passphrase = 'setup-test-passphrase-1234567890';
      const plaintext = 'sk-test-key-12345678901';
      const originalArgv = process.argv;
      process.argv = [
        'node',
        'setup',
        '--non-interactive',
        '--keys', `main:${plaintext}`,
        '--encryption-key', passphrase,
        '--no-smoke-test',
        '--no-opencode-config',
        '--quiet',
        '--config', tmpDir,
      ];

      try {
        await setup(tmpDir, true);
      } finally {
        process.argv = originalArgv;
      }

      const raw = readFileSync(join(tmpDir, 'config.yaml'), 'utf-8');
      const parsed = parseYaml(raw) as {
        keys: Array<{ label: string; key: string }>;
      };

      // The envelope binds the ciphertext to the key label; the real loader
      // must open it with only SAROS_PASSPHRASE in the environment.
      expect(parsed.keys[0].key).toMatch(/^enc:v1:/);
      expect(decryptValue(parsed.keys[0].key, passphrase, 'main')).toEqual({
        ok: true,
        value: plaintext,
      });

      const previousPassphrase = process.env.SAROS_PASSPHRASE;
      const previousArgv = process.argv;
      try {
        process.env.SAROS_PASSPHRASE = passphrase;
        process.argv = ['node', 'setup'];
        const loaded = loadConfig(join(tmpDir, 'config.yaml'));
        expect(loaded.keys[0]).toMatchObject({ label: 'main', encrypted: true });
        expect(loaded.keys[0].key).toBe(plaintext);
      } finally {
        if (previousPassphrase === undefined) delete process.env.SAROS_PASSPHRASE;
        else process.env.SAROS_PASSPHRASE = previousPassphrase;
        process.argv = previousArgv;
      }

      expect(raw).toContain('SAROS_PASSPHRASE');
      expect(raw).not.toContain('OPENCODE_GO_ENCRYPTION_KEY');
      expect(raw).not.toContain('enc:scrypt:');
    });
  });
});
