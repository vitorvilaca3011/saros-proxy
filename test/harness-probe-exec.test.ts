/**
 * harness-probe-exec.test.ts — integration tests for the production
 * defaults of the harness probe: spawnExec (real subprocesses, with node
 * itself standing in for the harness), defaultHealthCheck and
 * defaultServedModels (real HTTP against a local 127.0.0.1 server).
 * harness-probe.test.ts injects fakes for all three; this file exercises
 * the real ones so runProbe()'s failure mapping is covered end to end —
 * no harness binary, no network beyond the loopback, no token spend.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type * as childProcess from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runProbe, type HarnessProbe } from '../src/cli/harness-probe.js';

// Fixture id, never a real catalog model: a models:refresh must not break this.
const MODEL = 'fake-model-a';

let servers: Server[] = [];

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(servers.map(async (server) => {
    server.closeAllConnections();
    const closed = Promise.withResolvers<void>();
    server.close(() => closed.resolve());
    await closed.promise;
  }));
  servers = [];
});

type Route = (req: IncomingMessage, res: ServerResponse) => void;

/** Local stub of the proxy's /health and /v1/models endpoints. */
async function startProxyStub(routes: Record<string, Route>): Promise<number> {
  const server = createServer((req, res) => {
    const path = req.url ?? '';
    for (const [routePath, handler] of Object.entries(routes)) {
      if (routePath === path) {
        handler(req, res);
        return;
      }
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{"error":"not found"}');
  });
  const listening = Promise.withResolvers<void>();
  server.listen(0, '127.0.0.1', () => listening.resolve());
  await listening.promise;
  servers.push(server);
  return (server.address() as AddressInfo).port;
}

async function startHealthyStub(): Promise<number> {
  return startProxyStub({
    '/health': (_req, res) => json(res, 200, { status: 'ok' }),
    '/v1/models': (_req, res) => json(res, 200, { data: [{ id: MODEL }] }),
  });
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

function fakeProbe(argv: string[], opts: { port: number; models?: string[]; timeoutMs?: number }): HarnessProbe {
  return {
    name: 'fake',
    configPath: () => '/unused-in-exec-tests',
    inspect: () => ({
      baseUrl: `http://127.0.0.1:${opts.port}/zen/go/v1`,
      models: opts.models ?? [MODEL],
      problems: [],
    }),
    headless: () => ({
      argv,
      timeoutMs: opts.timeoutMs ?? 10_000,
      parse: (stdout: string) =>
        stdout.trim().length > 0
          ? { ok: true }
          : { ok: false, detail: 'harness produced no output' },
    }),
  };
}

/**
 * Runs runProbe() with exec/servedModels/healthCheck deliberately omitted,
 * so the production defaults (spawnExec, defaultServedModels,
 * defaultHealthCheck) are the ones under test.
 */
async function runDefaults(
  port: number,
  probe: HarnessProbe,
): Promise<{ exitCode: number; output: string }> {
  let clock = 1_000;
  const exitCode = await runProbe({
    config: { port },
    modelOverride: MODEL,
    now: () => (clock += 5),
    registry: { fake: probe },
    selection: ['fake'],
  });
  return {
    exitCode,
    output: vi.mocked(console.log).mock.calls.map((call) => call.join(' ')).join('\n'),
  };
}

// ---------------------------------------------------------------------------
// spawnExec — real subprocesses
// ---------------------------------------------------------------------------

describe('spawnExec — real subprocesses (production default exec)', () => {
  it('captures stdout from a real child process and exits 0', async () => {
    const port = await startHealthyStub();
    const result = await runDefaults(port, fakeProbe([process.execPath, '-e', 'console.log("ok")'], { port }));
    expect(result.exitCode).toBe(0);
    expect(result.output).toMatch(/✓ fake · 1 models · \d+ ms/);
  });

  it('maps a non-zero exit to "exited <code>: <first stderr line>"', async () => {
    const port = await startHealthyStub();
    const result = await runDefaults(
      port,
      fakeProbe([process.execPath, '-e', 'console.error("boom"); process.exit(3)'], { port }),
    );
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('✗ fake · exited 3: boom');
  });

  it('names a missing binary', async () => {
    const port = await startHealthyStub();
    const result = await runDefaults(port, fakeProbe(['saros-proxy-probe-nonexistent-binary-xyz'], { port }));
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('✗ fake · binary not found: saros-proxy-probe-nonexistent-binary-xyz');
  });

  // Real wall-clock kill by design: the timeout under test is spawnSync's
  // platform-enforced SIGTERM to the child; fake timers cannot influence it.
  it('maps a runaway process to a timeout', async () => {
    const port = await startHealthyStub();
    const result = await runDefaults(
      port,
      fakeProbe([process.execPath, '-e', 'setTimeout(() => {}, 30000)'], { port, timeoutMs: 600 }),
    );
    expect(result.exitCode).toBe(1);
    expect(result.output).toMatch(/✗ fake · timed out after/);
  });
  it('reports a SIGSEGV death as a signal, not a timeout', async () => {
    const port = await startHealthyStub();
    const result = await runDefaults(
      port,
      fakeProbe([process.execPath, '-e', "process.kill(process.pid, 'SIGSEGV')"], { port }),
    );
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('✗ fake · killed by signal SIGSEGV');
  });

  it('names EACCES when the binary is not executable', async () => {
    const port = await startHealthyStub();
    const notExecutable = join(mkdtempSync(join(tmpdir(), 'probe-eacces-')), 'harness');
    writeFileSync(notExecutable, '#!/bin/sh\nexit 0\n', 'utf-8');
    const result = await runDefaults(port, fakeProbe([notExecutable], { port }));
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain(`✗ fake · could not run ${notExecutable}: EACCES`);
  });

  it('names the 16 MB buffer overflow as ENOBUFS', async () => {
    const port = await startHealthyStub();
    const result = await runDefaults(
      port,
      fakeProbe([process.execPath, '-e', "process.stdout.write('x'.repeat(17 * 1024 * 1024))"], { port }),
    );
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('✗ fake · output exceeded the 16 MB buffer limit');
  });
});

// ---------------------------------------------------------------------------
// defaultHealthCheck — real HTTP
// ---------------------------------------------------------------------------

describe('defaultHealthCheck — real HTTP', () => {
  it('fails every harness when /health answers 500', async () => {
    const port = await startProxyStub({
      '/health': (_req, res) => json(res, 500, { status: 'down' }),
    });
    const result = await runDefaults(port, fakeProbe([process.execPath, '-e', 'void 0'], { port }));
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain(`✗ fake · proxy not reachable at http://127.0.0.1:${port}`);
  });

  it('fails every harness when nothing listens on the port', async () => {
    const server = createServer();
    const listening = Promise.withResolvers<void>();
    server.listen(0, '127.0.0.1', () => listening.resolve());
    await listening.promise;
    const port = (server.address() as AddressInfo).port;
    const closed = Promise.withResolvers<void>();
    server.close(() => closed.resolve());
    await closed.promise;
    const result = await runDefaults(port, fakeProbe([process.execPath, '-e', 'void 0'], { port }));
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('proxy not reachable');
  });
});

// ---------------------------------------------------------------------------
// defaultServedModels — real HTTP
// ---------------------------------------------------------------------------

describe('defaultServedModels — real HTTP', () => {
  it('skips the cross-check when /v1/models answers 500', async () => {
    const port = await startProxyStub({
      '/health': (_req, res) => json(res, 200, { status: 'ok' }),
      '/v1/models': (_req, res) => json(res, 500, { error: 'boom' }),
    });
    const result = await runDefaults(port, fakeProbe([process.execPath, '-e', 'console.log(1)'], { port }));
    expect(result.exitCode).toBe(0);
    expect(result.output).toMatch(/cross-check skipped/i);
    expect(result.output).toMatch(/✓ fake · 1 models/);
  });

  it('treats a non-array data field as unreadable (warning, not a hard fail)', async () => {
    const port = await startProxyStub({
      '/health': (_req, res) => json(res, 200, { status: 'ok' }),
      '/v1/models': (_req, res) => json(res, 200, { data: 'not-an-array' }),
    });
    const result = await runDefaults(port, fakeProbe([process.execPath, '-e', 'console.log(1)'], { port }));
    expect(result.exitCode).toBe(0);
    expect(result.output).toMatch(/cross-check skipped/i);
  });

  it('filters non-string ids out of the served list', async () => {
    const port = await startProxyStub({
      '/health': (_req, res) => json(res, 200, { status: 'ok' }),
      '/v1/models': (_req, res) => json(res, 200, {
        data: [{ id: MODEL }, { id: 42 }, { other: 'x' }],
      }),
    });
    const result = await runDefaults(port, fakeProbe([process.execPath, '-e', 'console.log(1)'], { port }));
    expect(result.exitCode).toBe(0);
    expect(result.output).toMatch(/✓ fake · 1 models/);
  });

  it('returns null when the models response is not JSON', async () => {
    const port = await startProxyStub({
      '/health': (_req, res) => json(res, 200, { status: 'ok' }),
      '/v1/models': (_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('not json at all');
      },
    });
    const result = await runDefaults(port, fakeProbe([process.execPath, '-e', 'console.log(1)'], { port }));
    expect(result.exitCode).toBe(0);
    expect(result.output).toMatch(/cross-check skipped/i);
  });
});

// ---------------------------------------------------------------------------
// spawnExec — win32 timeout tree-kill (mocked; unit tests run on Linux only)
// ---------------------------------------------------------------------------

describe('spawnExec — win32 timeout tree-kill', () => {
  it('runs taskkill /T /F when a win32 child times out', async () => {
    const spawnSyncMock = vi.fn((..._args: unknown[]): childProcess.SpawnSyncReturns<string> => ({
      pid: 4242,
      output: [],
      stdout: '',
      stderr: '',
      status: null,
      signal: 'SIGKILL',
      error: Object.assign(new Error('spawnSync ETIMEDOUT'), { code: 'ETIMEDOUT' }),
    }));
    vi.resetModules();
    vi.doMock('node:child_process', async (importOriginal) => {
      const actual = await importOriginal<childProcess>();
      return { ...actual, spawnSync: spawnSyncMock };
    });
    const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
      // Dynamic import is intentional: vi.resetModules() + vi.doMock() must be in
      // place before harness-probe.js loads, so its spawnSync import resolves to
      // the mock; a static import would bind the original module instance.
      const { runProbe: freshRunProbe } = await import('../src/cli/harness-probe.js');
      let clock = 1_000;
      const exitCode = await freshRunProbe({
        config: { port: 1 },
        modelOverride: MODEL,
        now: () => (clock += 5),
        registry: { fake: fakeProbe(['ignored'], { port: 1 }) },
        selection: ['fake'],
        // Injected so the test never touches the network: only the win32
        // tree-kill branch of spawnExec is under test here.
        healthCheck: async () => true,
        servedModels: async () => null,
      });
      expect(exitCode).toBe(1);
      expect(vi.mocked(console.log).mock.calls.map((call) => call.join(' ')).join('\n'))
        .toMatch(/✗ fake · timed out after/);
      const taskkillCall = spawnSyncMock.mock.calls.find((call) => call[0] === 'taskkill');
      expect(taskkillCall).toBeDefined();
      expect(taskkillCall?.[1]).toEqual(['/T', '/F', '/PID', '4242']);
    } finally {
      if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
      vi.doUnmock('node:child_process');
      vi.resetModules();
    }
  });
});