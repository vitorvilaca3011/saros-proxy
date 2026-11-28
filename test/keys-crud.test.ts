/**
 * keys-crud.test.ts — `saros-proxy keys add|replace|enable|disable|rm`.
 *
 * Every case gets a throwaway config directory. Assertions never embed a real
 * credential: fixtures are obviously fake and the output is checked for the
 * full fixture value, not only for a substring.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { PassThrough, Readable } from 'node:stream';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parse, parseDocument, type YAMLMap } from 'yaml';
import {
  assertUniqueLabel,
  encryptConfigFile,
  findKeyNode,
  runKeysCommand,
  setEnabledFlag,
  type KeysCommandOptions,
} from '../src/cli/keys.js';
import { decryptValue, encryptValue, isEnvelope } from '../src/secrets/envelope.js';
import { loadConfig } from '../src/config.js';
import { DEFAULT_PORT } from '../src/constants.js';
import type { KeyIdentification } from '../src/providers/index.js';

const PASSPHRASE = 'keys-crud-passphrase-fixture';
const PASSPHRASE_B = 'keys-crud-other-passphrase-fixture';
const KEY_A = 'oc_sk_keys_crud_first_key_0001';
const KEY_B = 'user_keys_crud_second_key_0002';
const KEY_C = 'oc_sk_keys_crud_third_key_0003';
const KEY_NEW = 'oc_sk_keys_crud_rotated_key_0004';
const KEY_AMBIGUOUS = 'sk-keys_crud_ambiguous_key_0005';
/** Exactly the 20-character minimum: it still must be masked. */
const KEY_MIN = 'oc_sk_12345678901234';

interface FixtureKey {
  label: string;
  key: string;
  provider?: string;
  enabled?: boolean;
}

function fixtureYaml(keys: FixtureKey[], port = 45999): string {
  const lines = ['# keep this comment', `port: ${port}`, 'keys:'];
  for (const entry of keys) {
    lines.push(`  - label: ${entry.label}`, `    key: ${entry.key}`);
    if (entry.provider) lines.push(`    provider: ${entry.provider}`);
    if (entry.enabled === false) lines.push('    enabled: false');
  }
  return `${lines.join('\n')}\n`;
}

function readKeys(path: string): Array<Record<string, unknown>> {
  const parsed = parse(readFileSync(path, 'utf-8')) as {
    keys?: Array<Record<string, unknown>>;
  };
  return parsed.keys ?? [];
}

function sha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

interface BackupSnapshot {
  content: string;
  mode: number;
}

/** One open fd for metadata and content, so the path is resolved once. */
function readBackup(path: string): BackupSnapshot {
  const fd = openSync(path, 'r');
  try {
    return {
      content: readFileSync(fd, 'utf-8'),
      mode: fstatSync(fd).mode & 0o777,
    };
  } finally {
    closeSync(fd);
  }
}

function tty(): PassThrough {
  const input = new PassThrough();
  Object.defineProperty(input, 'isTTY', { value: true, configurable: true });
  return input;
}

function stdinLine(value: string): Readable {
  return Readable.from([`${value}\n`]);
}

function identification(
  provider: KeyIdentification['provider'],
  confidence: KeyIdentification['confidence'],
): KeyIdentification {
  return { provider, confidence, attempts: [] };
}

describe('keys add|replace|enable|disable|rm', () => {
  let tempDir: string;
  let configPath: string;
  let logs: string[];
  let errors: string[];

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'saros-keys-crud-'));
    configPath = join(tempDir, 'config.yaml');
    logs = [];
    errors = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(' '));
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(tempDir, { recursive: true, force: true });
  });

  function output(): string {
    return `${logs.join('\n')}\n${errors.join('\n')}`;
  }

  function opts(extra: KeysCommandOptions = {}): KeysCommandOptions {
    return {
      configPath,
      env: {},
      platform: 'linux',
      allowTty: false,
      probeDaemon: async () => ({ ok: false }),
      ...extra,
    };
  }

  function writeFixture(keys: FixtureKey[], port = 45999): void {
    writeFileSync(configPath, fixtureYaml(keys, port), 'utf-8');
  }

  // -------------------------------------------------------------------------
  // add
  // -------------------------------------------------------------------------

  it('appends a plaintext key, preserves comments and infers the provider', async () => {
    writeFixture([
      { label: 'alpha', key: KEY_A },
      { label: 'beta', key: KEY_B, provider: 'commandcode' },
    ]);

    const code = await runKeysCommand(['add', 'gamma', '--key-stdin', '--no-probe'], opts({
      input: stdinLine(KEY_NEW),
    }));

    expect(code).toBe(0);
    const raw = readFileSync(configPath, 'utf-8');
    expect(raw).toContain('# keep this comment');
    const keys = readKeys(configPath);
    expect(keys.map((entry) => entry.label)).toEqual(['alpha', 'beta', 'gamma']);
    expect(keys[0]).toMatchObject({ label: 'alpha', key: KEY_A });
    expect(keys[2]).toMatchObject({ label: 'gamma', key: KEY_NEW, provider: 'opencode-go' });
    expect(raw).not.toContain('enc:v1:');

    expect(logs.join('\n')).toContain('Added key "gamma"');
    expect(logs.join('\n')).toContain('Provider: opencode-go');
    expect(logs.join('\n')).toMatch(/plaintext/i);
    expect(output()).not.toContain(KEY_NEW);
  });

  it('creates the keys list when the config has none', async () => {
    writeFileSync(configPath, 'port: 45999\n', 'utf-8');

    const code = await runKeysCommand(['add', 'first', '--key-stdin', '--no-probe'], opts({
      input: stdinLine(KEY_A),
    }));

    expect(code).toBe(0);
    expect(readKeys(configPath)).toEqual([
      { label: 'first', key: KEY_A, provider: 'opencode-go' },
    ]);
  });

  it('creates the keys list when the field is empty', async () => {
    writeFileSync(configPath, 'port: 45999\nkeys:\n', 'utf-8');

    const code = await runKeysCommand(['add', 'first', '--key-stdin', '--no-probe'], opts({
      input: stdinLine(KEY_A),
    }));

    expect(code).toBe(0);
    expect(readKeys(configPath)).toEqual([
      { label: 'first', key: KEY_A, provider: 'opencode-go' },
    ]);
  });

  it('exits 1 when stdin closes without a key', async () => {
    writeFixture([{ label: 'alpha', key: KEY_A }]);

    const code = await runKeysCommand(['add', 'gamma', '--key-stdin', '--no-probe'], opts({
      input: Readable.from([]),
    }));

    expect(code).toBe(1);
    expect(errors.join('\n')).toContain('No API key on stdin');
  });

  it('rejects a duplicate label without touching the file', async () => {
    writeFixture([{ label: 'alpha', key: KEY_A }]);
    const before = sha256(configPath);

    const code = await runKeysCommand(['add', 'alpha', '--key-stdin', '--no-probe'], opts({
      input: stdinLine(KEY_NEW),
    }));

    expect(code).toBe(1);
    expect(errors.join('\n')).toContain('already exists');
    expect(errors.join('\n')).toContain('keys replace alpha');
    expect(sha256(configPath)).toBe(before);
    expect(output()).not.toContain(KEY_NEW);
  });

  it('refuses to change a label that appears twice in the config', async () => {
    writeFixture([
      { label: 'dup', key: KEY_A },
      { label: 'other', key: KEY_B },
      { label: 'dup', key: KEY_C },
    ]);
    const before = sha256(configPath);

    expect(await runKeysCommand(['rm', 'dup'], opts())).toBe(1);
    expect(errors.join('\n')).toContain('"dup" appears twice (keys[0], keys[2])');
    expect(errors.join('\n')).toContain('fix the config by hand');
    expect(sha256(configPath)).toBe(before);

    errors.length = 0;
    expect(await runKeysCommand(['disable', 'dup'], opts())).toBe(1);
    expect(errors.join('\n')).toContain('appears twice');
    expect(sha256(configPath)).toBe(before);
  });

  it('rejects a structurally invalid key without writing', async () => {
    writeFixture([{ label: 'alpha', key: KEY_A }]);
    const before = sha256(configPath);

    const code = await runKeysCommand(['add', 'gamma', '--key-stdin', '--no-probe'], opts({
      input: stdinLine('short-key'),
    }));

    expect(code).toBe(1);
    expect(errors.join('\n')).toContain('Not a valid API key');
    expect(sha256(configPath)).toBe(before);
  });

  it('refuses a missing input channel, naming both accepted channels', async () => {
    writeFixture([{ label: 'alpha', key: KEY_A }]);
    const before = sha256(configPath);

    const code = await runKeysCommand(['add', 'gamma', '--no-probe'], opts({
      input: new PassThrough(),
    }));

    expect(code).toBe(1);
    expect(errors.join('\n')).toContain('--key-stdin');
    expect(errors.join('\n')).toMatch(/terminal/i);
    expect(errors.join('\n')).toMatch(/never accepted as arguments/i);
    expect(sha256(configPath)).toBe(before);
  });

  it('refuses a key passed positionally without echoing it', async () => {
    writeFixture([{ label: 'alpha', key: KEY_A }]);
    const before = sha256(configPath);

    const code = await runKeysCommand(['add', 'gamma', KEY_NEW, '--no-probe'], opts());

    expect(code).toBe(1);
    expect(errors.join('\n')).toContain('--key-stdin');
    expect(errors.join('\n')).toMatch(/never accepted as arguments/i);
    expect(output()).not.toContain(KEY_NEW);
    expect(sha256(configPath)).toBe(before);
  });

  it('reads the key from a hidden TTY prompt', async () => {
    writeFixture([{ label: 'alpha', key: KEY_A }]);
    const input = tty();

    const pending = runKeysCommand(['add', 'gamma', '--no-probe'], opts({
      input,
      output: new PassThrough(),
      allowTty: false,
    }));
    input.write(`${KEY_NEW}\n`);

    expect(await pending).toBe(0);
    expect(readKeys(configPath)[1]).toMatchObject({ label: 'gamma', key: KEY_NEW });
  });

  it('falls back to process.stdin when no stream option is given', async () => {
    writeFixture([{ label: 'alpha', key: KEY_A }]);
    const originalStdin = process.stdin;
    Object.defineProperty(process, 'stdin', {
      value: stdinLine(KEY_NEW),
      configurable: true,
    });
    try {
      const code = await runKeysCommand(['add', 'gamma', '--key-stdin', '--no-probe'], {
        configPath,
        env: {},
        platform: 'linux',
        allowTty: false,
        probeDaemon: async () => ({ ok: false }),
      });
      expect(code).toBe(0);
    } finally {
      Object.defineProperty(process, 'stdin', { value: originalStdin, configurable: true });
    }
    expect(readKeys(configPath)[1]).toMatchObject({ key: KEY_NEW });
  });

  it('honours --provider for an ambiguous prefix', async () => {
    writeFixture([{ label: 'alpha', key: KEY_A }]);

    const code = await runKeysCommand(
      ['add', 'gamma', '--key-stdin', '--no-probe', '--provider', 'commandcode'],
      opts({ input: stdinLine(KEY_AMBIGUOUS) }),
    );

    expect(code).toBe(0);
    expect(readKeys(configPath)[1]).toMatchObject({
      key: KEY_AMBIGUOUS,
      provider: 'commandcode',
    });
  });

  it('identifies the provider through the smoke-test path', async () => {
    writeFixture([{ label: 'alpha', key: KEY_A }]);
    const identify = vi.fn(async (key: string) => {
      expect(key).toBe(KEY_NEW);
      return identification('commandcode', 'verified');
    });

    const code = await runKeysCommand(['add', 'gamma', '--key-stdin'], opts({
      input: stdinLine(KEY_NEW),
      identify,
    }));

    expect(code).toBe(0);
    expect(identify).toHaveBeenCalledWith(KEY_NEW);
    expect(readKeys(configPath)[1]).toMatchObject({ provider: 'commandcode' });
  });

  it('rejects a key the provider identifies as invalid', async () => {
    writeFixture([{ label: 'alpha', key: KEY_A }]);
    const before = sha256(configPath);
    const identify = vi.fn(async (key: string) => {
      expect(key).toBe(KEY_NEW);
      return identification(null, 'invalid');
    });

    const code = await runKeysCommand(['add', 'gamma', '--key-stdin'], opts({
      input: stdinLine(KEY_NEW),
      identify,
    }));

    expect(code).toBe(1);
    expect(identify).toHaveBeenCalledWith(KEY_NEW);
    expect(errors.join('\n')).toContain('nothing was written');
    expect(errors.join('\n')).toContain('--provider');
    expect(sha256(configPath)).toBe(before);
  });

  it('reports a failed identification request instead of guessing', async () => {
    writeFixture([{ label: 'alpha', key: KEY_A }]);
    const before = sha256(configPath);

    const code = await runKeysCommand(['add', 'gamma', '--key-stdin'], opts({
      input: stdinLine(KEY_NEW),
      identify: async () => {
        throw new Error('network down');
      },
    }));

    expect(code).toBe(1);
    expect(errors.join('\n')).toContain('Could not identify the provider');
    expect(sha256(configPath)).toBe(before);
  });

  it('writes plaintext without asking for a passphrase when the config has none', async () => {
    writeFixture([{ label: 'alpha', key: KEY_A }]);
    const run = vi.fn();

    const code = await runKeysCommand(['add', 'gamma', '--key-stdin', '--no-probe'], opts({
      input: stdinLine(KEY_NEW),
      run,
    }));

    expect(code).toBe(0);
    expect(run).not.toHaveBeenCalled();
    expect(logs.join('\n')).toMatch(/plaintext/i);
    expect(logs.join('\n')).toContain('keys encrypt');
    expect(readKeys(configPath)[1]).toMatchObject({ key: KEY_NEW });
  });

  it.skipIf(process.platform === 'win32')(
    'seals the new key by default when the config already holds an envelope',
    async () => {
      writeFileSync(
        configPath,
        fixtureYaml([{ label: 'sealed', key: encryptValue(KEY_A, PASSPHRASE, 'sealed') }]),
        'utf-8',
      );
      const binDir = join(tempDir, 'bin');
      mkdirSync(binDir);
      const secretTool = join(binDir, 'secret-tool');
      writeFileSync(
        secretTool,
        `#!/bin/sh\nif [ "$1" = "lookup" ]; then printf '%s\\n' '${PASSPHRASE}'; exit 0; fi\nexit 1\n`,
        'utf-8',
      );
      chmodSync(secretTool, 0o755);
      vi.stubEnv('PATH', `${binDir}:${process.env.PATH ?? ''}`);
      vi.stubEnv('SAROS_PASSPHRASE', '');
      try {
        const code = await runKeysCommand(['add', 'gamma', '--key-stdin', '--no-probe'], opts({
          input: stdinLine(KEY_NEW),
        }));

        expect(code).toBe(0);
        const gamma = readKeys(configPath)[1];
        expect(isEnvelope(gamma.key)).toBe(true);
        expect(decryptValue(gamma.key as string, PASSPHRASE, 'gamma')).toEqual({
          ok: true,
          value: KEY_NEW,
        });
        expect(gamma.provider).toBe('opencode-go');
        // loadConfig resolves the passphrase through the fake store on PATH.
        expect(loadConfig(configPath).keys).toHaveLength(2);
        expect(logs.join('\n')).toContain('OS secret store');
        expect(logs.join('\n')).not.toContain('requires a passphrase source');
        expect(output()).not.toContain(KEY_NEW);
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it('leaves the file byte-identical when the passphrase does not open it', async () => {
    writeFileSync(
      configPath,
      fixtureYaml([{ label: 'sealed', key: encryptValue(KEY_A, PASSPHRASE, 'sealed') }]),
      'utf-8',
    );
    const before = sha256(configPath);

    const code = await runKeysCommand(['add', 'gamma', '--key-stdin', '--no-probe'], opts({
      input: stdinLine(KEY_NEW),
      passphrase: 'definitely-the-wrong-passphrase',
    }));

    expect(code).toBe(1);
    expect(errors.join('\n')).toContain('does not open');
    expect(errors.join('\n')).toContain('nothing was written');
    expect(sha256(configPath)).toBe(before);
    expect(existsSync(`${configPath}.backup`)).toBe(false);
    expect(output()).not.toContain(KEY_NEW);
  });

  it('names a damaged envelope instead of blaming the passphrase', async () => {
    writeFileSync(
      configPath,
      fixtureYaml([{ label: 'broken', key: 'enc:v1:garbage' }]),
      'utf-8',
    );
    const before = sha256(configPath);

    const code = await runKeysCommand(['add', 'gamma', '--key-stdin', '--no-probe'], opts({
      input: stdinLine(KEY_NEW),
      passphrase: PASSPHRASE,
    }));

    expect(code).toBe(1);
    expect(errors.join('\n')).toContain('broken');
    expect(errors.join('\n')).toContain('corrupt');
    expect(errors.join('\n')).not.toContain('does not open');
    expect(sha256(configPath)).toBe(before);
  });

  it('exits 1 naming the three sources when no passphrase is available', async () => {
    writeFileSync(
      configPath,
      fixtureYaml([{ label: 'sealed', key: encryptValue(KEY_A, PASSPHRASE, 'sealed') }]),
      'utf-8',
    );
    const before = sha256(configPath);

    const code = await runKeysCommand(['add', 'gamma', '--key-stdin', '--no-probe'], opts({
      input: stdinLine(KEY_NEW),
      run: () => ({ ok: false, stdout: '', reason: 'not populated' }),
    }));

    expect(code).toBe(1);
    expect(errors.join('\n')).toContain('SAROS_PASSPHRASE');
    expect(errors.join('\n')).toContain('saros-proxy secret set');
    expect(errors.join('\n')).toContain('saros-proxy serve');
    expect(sha256(configPath)).toBe(before);
  });

  it('--plaintext downgrades an encrypted config and warns how to close it', async () => {
    writeFileSync(
      configPath,
      fixtureYaml([{ label: 'sealed', key: encryptValue(KEY_A, PASSPHRASE, 'sealed') }]),
      'utf-8',
    );

    const code = await runKeysCommand(
      ['add', 'gamma', '--key-stdin', '--no-probe', '--plaintext'],
      opts({ input: stdinLine(KEY_NEW) }),
    );

    expect(code).toBe(0);
    const gamma = readKeys(configPath)[1];
    expect(gamma.key).toBe(KEY_NEW);
    expect(logs.join('\n')).toMatch(/downgrade/i);
    expect(logs.join('\n')).toContain('keys encrypt');

    const loaded = loadConfig(configPath, { passphrase: PASSPHRASE });
    expect(loaded.keys.map((entry) => entry.key)).toEqual([KEY_A, KEY_NEW]);
  });

  it('warns about legacy enc:scrypt keys when the new value is plaintext', async () => {
    writeFileSync(
      configPath,
      fixtureYaml([{ label: 'legacy', key: 'enc:scrypt:c2FsdA==:aXY=:Y3Q=:dGFn' }]),
      'utf-8',
    );

    const code = await runKeysCommand(['add', 'gamma', '--key-stdin', '--no-probe'], opts({
      input: stdinLine(KEY_NEW),
    }));

    expect(code).toBe(0);
    expect(readKeys(configPath)[1]).toMatchObject({ key: KEY_NEW });
    expect(logs.join('\n')).toContain('enc:scrypt');
    expect(logs.join('\n')).toContain('OPENCODE_GO_ENCRYPTION_KEY');
  });

  it('warns about legacy keys even when the new value is sealed', async () => {
    writeFileSync(
      configPath,
      fixtureYaml([{ label: 'legacy', key: 'enc:scrypt:c2FsdA==:aXY=:Y3Q=:dGFn' }]),
      'utf-8',
    );

    const code = await runKeysCommand(
      ['add', 'gamma', '--key-stdin', '--no-probe', '--encrypt'],
      opts({ input: stdinLine(KEY_NEW), passphrase: PASSPHRASE }),
    );

    expect(code).toBe(0);
    expect(isEnvelope(readKeys(configPath)[1].key as string)).toBe(true);
    expect(logs.join('\n')).toContain('enc:scrypt');
    expect(logs.join('\n')).toContain('OPENCODE_GO_ENCRYPTION_KEY');
  });

  it('verifies the passphrase against existing envelopes before keys encrypt', async () => {
    writeFileSync(
      configPath,
      fixtureYaml([
        { label: 'sealed', key: encryptValue(KEY_A, PASSPHRASE, 'sealed') },
        { label: 'plain', key: KEY_B },
      ]),
      'utf-8',
    );
    const before = sha256(configPath);

    expect(await encryptConfigFile({ configPath, passphrase: PASSPHRASE_B })).toBe(1);
    expect(errors.join('\n')).toContain('does not open');
    expect(sha256(configPath)).toBe(before);

    expect(await encryptConfigFile({ configPath, passphrase: PASSPHRASE })).toBe(0);
    const stored = readKeys(configPath);
    expect(stored.every((entry) => isEnvelope(entry.key))).toBe(true);
    const loaded = loadConfig(configPath, { passphrase: PASSPHRASE });
    expect(loaded.keys.map((entry) => entry.key).sort()).toEqual([KEY_A, KEY_B].sort());
  });

  it('repins each contradicting provider during keys encrypt, naming the node', async () => {
    writeFileSync(
      configPath,
      fixtureYaml([
        { label: 'first', key: KEY_B, provider: 'opencode-go' },
        { label: 'second', key: KEY_B, provider: 'opencode-go' },
      ]),
      'utf-8',
    );

    expect(await encryptConfigFile({ configPath, passphrase: PASSPHRASE })).toBe(0);
    expect(readKeys(configPath).map((entry) => entry.provider)).toEqual([
      'commandcode',
      'commandcode',
    ]);
    const warnings = logs.filter((line) =>
      line.includes('former provider opencode-go replaced by commandcode, inferred from the key prefix'),
    );
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain('"first"');
    expect(warnings[1]).toContain('"second"');
  });

  it.skipIf(process.platform === 'win32')(
    'does not claim a repin when keys encrypt cannot write',
    async () => {
      writeFileSync(
        configPath,
        fixtureYaml([{ label: 'plain', key: KEY_B, provider: 'opencode-go' }]),
        'utf-8',
      );
      const victim = join(tempDir, 'victim.txt');
      writeFileSync(victim, 'do-not-touch', 'utf-8');
      symlinkSync(victim, `${configPath}.backup`);
      const before = sha256(configPath);

      expect(await encryptConfigFile({ configPath, passphrase: PASSPHRASE })).toBe(1);
      expect(sha256(configPath)).toBe(before);
      expect(logs.join('\n')).not.toContain('former provider');
      expect(readFileSync(victim, 'utf-8')).toBe('do-not-touch');
    },
  );

  it('asks twice for the first TTY passphrase in keys encrypt', async () => {
    writeFixture([{ label: 'alpha', key: KEY_A }]);
    const before = sha256(configPath);
    const input = tty();
    const confirmPassphrase = vi.fn(async () => 'different-passphrase');

    const pending = encryptConfigFile({
      configPath,
      input,
      output: new PassThrough(),
      allowTty: true,
      env: {},
      platform: 'linux',
      run: () => ({ ok: false, stdout: '', reason: 'not populated' }),
      confirmPassphrase,
    });
    input.write(`${PASSPHRASE}\n`);

    expect(await pending).toBe(1);
    expect(errors.join('\n')).toContain('do not match');
    expect(confirmPassphrase).toHaveBeenCalledTimes(1);
    expect(sha256(configPath)).toBe(before);
    expect(existsSync(`${configPath}.backup`)).toBe(false);
  });

  it('seals keys encrypt after a confirmed first TTY passphrase', async () => {
    writeFixture([{ label: 'alpha', key: KEY_A }]);
    const original = readFileSync(configPath, 'utf-8');
    const input = tty();
    const confirmPassphrase = vi.fn(async () => PASSPHRASE);

    const pending = encryptConfigFile({
      configPath,
      input,
      output: new PassThrough(),
      allowTty: true,
      env: {},
      platform: 'linux',
      run: () => ({ ok: false, stdout: '', reason: 'not populated' }),
      confirmPassphrase,
    });
    input.write(`${PASSPHRASE}\n`);

    expect(await pending).toBe(0);
    expect(confirmPassphrase).toHaveBeenCalledTimes(1);
    expect(readFileSync(configPath, 'utf-8')).toContain('enc:v1:');
    expect(readFileSync(`${configPath}.backup`, 'utf-8')).toBe(original);
    expect(loadConfig(configPath, { passphrase: PASSPHRASE }).keys).toHaveLength(1);
  });

  it('--encrypt seals a value even in an all-plaintext config', async () => {
    writeFixture([{ label: 'alpha', key: KEY_A }]);

    const code = await runKeysCommand(
      ['add', 'gamma', '--key-stdin', '--no-probe', '--encrypt'],
      opts({ input: stdinLine(KEY_NEW), passphrase: PASSPHRASE }),
    );

    expect(code).toBe(0);
    const gamma = readKeys(configPath)[1];
    expect(isEnvelope(gamma.key)).toBe(true);
    expect(decryptValue(gamma.key as string, PASSPHRASE, 'gamma')).toEqual({
      ok: true,
      value: KEY_NEW,
    });
    expect(logs.join('\n')).toContain('provided passphrase');
    expect(logs.join('\n')).toContain('requires a passphrase source');
    expect(logs.join('\n')).toContain('SAROS_PASSPHRASE');
    expect(logs.join('\n')).toContain('keys encrypt');
  });

  it('asks twice for a first TTY seal and refuses a mismatch', async () => {
    writeFixture([{ label: 'alpha', key: KEY_A }]);
    const before = sha256(configPath);
    const input = tty();
    const confirmPassphrase = vi.fn(async () => 'different-passphrase');

    const pending = runKeysCommand(['add', 'gamma', '--no-probe', '--encrypt'], opts({
      input,
      output: new PassThrough(),
      allowTty: true,
      run: () => ({ ok: false, stdout: '', reason: 'not populated' }),
      confirmPassphrase,
    }));
    input.write(`${KEY_NEW}\n`);
    await new Promise((resolve) => setImmediate(resolve));
    input.write(`${PASSPHRASE}\n`);

    expect(await pending).toBe(1);
    expect(errors.join('\n')).toContain('do not match');
    expect(confirmPassphrase).toHaveBeenCalledTimes(1);
    expect(sha256(configPath)).toBe(before);
    expect(existsSync(`${configPath}.backup`)).toBe(false);
  });

  it('seals a first TTY passphrase after confirmation and backs up the config', async () => {
    writeFixture([{ label: 'alpha', key: KEY_A }]);
    const original = readFileSync(configPath, 'utf-8');
    const input = tty();
    const confirmPassphrase = vi.fn(async () => PASSPHRASE);

    const pending = runKeysCommand(['add', 'gamma', '--no-probe', '--encrypt'], opts({
      input,
      output: new PassThrough(),
      allowTty: true,
      run: () => ({ ok: false, stdout: '', reason: 'not populated' }),
      confirmPassphrase,
    }));
    input.write(`${KEY_NEW}\n`);
    await new Promise((resolve) => setImmediate(resolve));
    input.write(`${PASSPHRASE}\n`);

    expect(await pending).toBe(0);
    expect(confirmPassphrase).toHaveBeenCalledTimes(1);
    const gamma = readKeys(configPath)[1];
    expect(decryptValue(gamma.key as string, PASSPHRASE, 'gamma')).toEqual({
      ok: true,
      value: KEY_NEW,
    });
    expect(readFileSync(`${configPath}.backup`, 'utf-8')).toBe(original);
  });

  it('suppresses the first-seal backup with --no-backup on add', async () => {
    writeFixture([{ label: 'alpha', key: KEY_A }]);

    const code = await runKeysCommand(
      ['add', 'gamma', '--key-stdin', '--no-probe', '--encrypt', '--no-backup'],
      opts({ input: stdinLine(KEY_NEW), passphrase: PASSPHRASE }),
    );

    expect(code).toBe(0);
    expect(existsSync(`${configPath}.backup`)).toBe(false);
    expect(isEnvelope(readKeys(configPath)[1].key as string)).toBe(true);
    expect(logs.join('\n')).toContain('No backup written');
  });

  it('uses SAROS_PASSPHRASE when the environment provides one', async () => {
    writeFileSync(
      configPath,
      fixtureYaml([{ label: 'sealed', key: encryptValue(KEY_A, PASSPHRASE, 'sealed') }]),
      'utf-8',
    );

    const code = await runKeysCommand(['add', 'gamma', '--key-stdin', '--no-probe'], opts({
      input: stdinLine(KEY_NEW),
      env: { SAROS_PASSPHRASE: PASSPHRASE },
    }));

    expect(code).toBe(0);
    expect(logs.join('\n')).toContain('SAROS_PASSPHRASE');
    const gamma = readKeys(configPath)[1];
    expect(decryptValue(gamma.key as string, PASSPHRASE, 'gamma')).toEqual({
      ok: true,
      value: KEY_NEW,
    });
  });

  // -------------------------------------------------------------------------
  // enable / disable
  // -------------------------------------------------------------------------

  it('toggles enabled idempotently without asking for a passphrase', async () => {
    writeFileSync(
      configPath,
      fixtureYaml([
        { label: 'sealed', key: encryptValue(KEY_A, PASSPHRASE, 'sealed') },
        { label: 'other', key: encryptValue(KEY_B, PASSPHRASE, 'other'), provider: 'commandcode' },
      ]),
      'utf-8',
    );
    const run = vi.fn();

    expect(await runKeysCommand(['disable', 'sealed'], opts({ run }))).toBe(0);
    expect(readKeys(configPath)[0].enabled).toBe(false);
    expect(logs.join('\n')).toContain('Disabled key "sealed"');

    logs.length = 0;
    expect(await runKeysCommand(['disable', 'sealed'], opts({ run }))).toBe(0);
    expect(logs.join('\n')).toContain('nothing to do');

    expect(await runKeysCommand(['enable', 'sealed'], opts({ run }))).toBe(0);
    expect(readKeys(configPath)[0].enabled).toBeUndefined();

    logs.length = 0;
    expect(await runKeysCommand(['enable', 'sealed'], opts({ run }))).toBe(0);
    expect(logs.join('\n')).toContain('nothing to do');
    expect(run).not.toHaveBeenCalled();
  });

  it('refuses to disable the last enabled key without --force', async () => {
    writeFixture([{ label: 'only', key: KEY_A }]);
    const before = sha256(configPath);

    expect(await runKeysCommand(['disable', 'only'], opts())).toBe(1);
    expect(errors.join('\n')).toContain('no enabled API keys');
    expect(sha256(configPath)).toBe(before);
    expect(readKeys(configPath)[0].enabled).toBeUndefined();

    errors.length = 0;
    expect(await runKeysCommand(['disable', 'only', '--force'], opts())).toBe(0);
    expect(readKeys(configPath)[0].enabled).toBe(false);
  });

  // -------------------------------------------------------------------------
  // rm
  // -------------------------------------------------------------------------

  it('removes a node, backs up once and keeps the first backup', async () => {
    writeFixture([
      { label: 'alpha', key: KEY_A },
      { label: 'beta', key: KEY_B, enabled: false },
      { label: 'gamma', key: KEY_C },
    ]);
    const original = readFileSync(configPath, 'utf-8');

    expect(await runKeysCommand(['rm', 'beta'], opts())).toBe(0);
    expect(readKeys(configPath).map((entry) => entry.label)).toEqual(['alpha', 'gamma']);
    const backupPath = `${configPath}.backup`;
    const firstBackup = readBackup(backupPath);
    expect(firstBackup.content).toBe(original);
    expect(firstBackup.mode).toBe(0o600);
    expect(logs.join('\n')).toContain('Removed key "beta"');

    expect(await runKeysCommand(['rm', 'alpha'], opts())).toBe(0);
    expect(readBackup(backupPath).content).toBe(original);

    expect(await runKeysCommand(['rm', 'gamma', '--no-backup', '--force'], opts())).toBe(0);
    expect(readBackup(backupPath).content).toBe(original);
    expect(readKeys(configPath)).toEqual([]);
    expect(logs.join('\n')).toContain('No backup written');
  });

  it('refuses to remove the last enabled key without --force', async () => {
    writeFixture([{ label: 'only', key: KEY_A }]);
    const before = sha256(configPath);

    expect(await runKeysCommand(['rm', 'only'], opts())).toBe(1);
    expect(errors.join('\n')).toContain('no enabled API keys');
    expect(sha256(configPath)).toBe(before);

    expect(await runKeysCommand(['rm', 'only', '--force'], opts())).toBe(0);
    expect(readKeys(configPath)).toEqual([]);
  });

  it('refuses to remove the only node even when it is already disabled', async () => {
    writeFixture([{ label: 'only', key: KEY_A, enabled: false }]);
    const before = sha256(configPath);

    expect(await runKeysCommand(['rm', 'only'], opts())).toBe(1);
    expect(errors.join('\n')).toContain('no enabled API keys');
    expect(sha256(configPath)).toBe(before);

    logs.length = 0;
    expect(await runKeysCommand(['disable', 'only'], opts())).toBe(0);
    expect(logs.join('\n')).toContain('nothing to do');

    expect(await runKeysCommand(['rm', 'only', '--force'], opts())).toBe(0);
    expect(readKeys(configPath)).toEqual([]);
  });

  it('refuses to disable the only enabled key when every other key is disabled', async () => {
    writeFixture([
      { label: 'alpha', key: KEY_A },
      { label: 'beta', key: KEY_B, enabled: false },
    ]);
    const before = sha256(configPath);

    expect(await runKeysCommand(['disable', 'alpha'], opts())).toBe(1);
    expect(errors.join('\n')).toContain('no enabled API keys');
    expect(sha256(configPath)).toBe(before);

    expect(await runKeysCommand(['rm', 'alpha'], opts())).toBe(1);
    expect(errors.join('\n')).toContain('no enabled API keys');
    expect(sha256(configPath)).toBe(before);
  });

  it('guards rm by the enabled keys that would remain, not by the node count', async () => {
    writeFixture([
      { label: 'alpha', key: KEY_A },
      { label: 'beta', key: KEY_B, enabled: false },
      { label: 'gamma', key: KEY_C, enabled: false },
    ]);
    const before = sha256(configPath);

    expect(await runKeysCommand(['rm', 'alpha'], opts())).toBe(1);
    expect(errors.join('\n')).toContain('no enabled API keys');
    expect(sha256(configPath)).toBe(before);

    // Removing a disabled node leaves the enabled alpha in place.
    expect(await runKeysCommand(['rm', 'beta'], opts())).toBe(0);
    expect(readKeys(configPath).map((entry) => entry.label)).toEqual(['alpha', 'gamma']);

    expect(await runKeysCommand(['rm', 'alpha', '--force'], opts())).toBe(0);
    expect(readKeys(configPath).map((entry) => entry.label)).toEqual(['gamma']);
  });

  it('disables or removes a key while another enabled key remains', async () => {
    writeFixture([
      { label: 'alpha', key: KEY_A },
      { label: 'beta', key: KEY_B },
      { label: 'gamma', key: KEY_C },
    ]);

    expect(await runKeysCommand(['disable', 'alpha'], opts())).toBe(0);
    expect(readKeys(configPath)[0].enabled).toBe(false);

    expect(await runKeysCommand(['rm', 'alpha'], opts())).toBe(0);
    expect(readKeys(configPath).map((entry) => entry.label)).toEqual(['beta', 'gamma']);
  });

  it.skipIf(process.platform === 'win32')(
    'preserves the config mode and writes the backup at 0600',
    async () => {
      writeFixture([
        { label: 'alpha', key: KEY_A },
        { label: 'beta', key: KEY_B },
      ]);
      chmodSync(configPath, 0o640);

      expect(await runKeysCommand(['disable', 'beta'], opts())).toBe(0);
      expect(statSync(configPath).mode & 0o777).toBe(0o640);

      expect(await runKeysCommand(['rm', 'beta'], opts())).toBe(0);
      expect(statSync(`${configPath}.backup`).mode & 0o777).toBe(0o600);
    },
  );

  // -------------------------------------------------------------------------
  // replace
  // -------------------------------------------------------------------------

  it('rotates a plaintext key, preserving enabled/provider and taking a backup', async () => {
    writeFixture([
      { label: 'alpha', key: KEY_A, provider: 'opencode-go', enabled: false },
      { label: 'beta', key: KEY_B, provider: 'commandcode' },
    ]);
    const original = readFileSync(configPath, 'utf-8');

    const code = await runKeysCommand(
      ['replace', 'alpha', '--key-stdin', '--no-probe'],
      opts({ input: stdinLine(KEY_NEW) }),
    );

    expect(code).toBe(0);
    const alpha = readKeys(configPath)[0];
    expect(alpha).toMatchObject({
      label: 'alpha',
      key: KEY_NEW,
      provider: 'opencode-go',
      enabled: false,
    });
    expect(readFileSync(`${configPath}.backup`, 'utf-8')).toBe(original);
    expect(readFileSync(configPath, 'utf-8')).toContain('# keep this comment');
    expect(logs.join('\n')).toContain('Replaced key "alpha"');
    expect(output()).not.toContain(KEY_NEW);
  });

  it('seals the replacement when the config is encrypted', async () => {
    writeFileSync(
      configPath,
      fixtureYaml([
        {
          label: 'sealed',
          key: encryptValue(KEY_A, PASSPHRASE, 'sealed'),
          provider: 'commandcode',
          enabled: false,
        },
      ]),
      'utf-8',
    );

    const code = await runKeysCommand(
      ['replace', 'sealed', '--key-stdin', '--no-probe'],
      opts({ input: stdinLine(KEY_NEW), passphrase: PASSPHRASE }),
    );

    expect(code).toBe(0);
    const sealed = readKeys(configPath)[0];
    expect(isEnvelope(sealed.key)).toBe(true);
    expect(decryptValue(sealed.key as string, PASSPHRASE, 'sealed')).toEqual({
      ok: true,
      value: KEY_NEW,
    });
    expect(sealed).toMatchObject({ provider: 'opencode-go', enabled: false });
    expect(logs.join('\n')).toContain(
      'former provider commandcode replaced by opencode-go, inferred from the key prefix',
    );
  });

  it('repins a contradicting provider inferred from a definitive key prefix', async () => {
    writeFixture([
      { label: 'alpha', key: KEY_A, provider: 'opencode-go' },
      { label: 'beta', key: KEY_B, provider: 'commandcode' },
    ]);

    const code = await runKeysCommand(
      ['replace', 'alpha', '--key-stdin', '--no-probe'],
      opts({ input: stdinLine(KEY_B) }),
    );

    expect(code).toBe(0);
    expect(readKeys(configPath)[0]).toMatchObject({
      key: KEY_B,
      provider: 'commandcode',
    });
    expect(logs.join('\n')).toContain(
      'former provider opencode-go replaced by commandcode, inferred from the key prefix',
    );
  });

  it('keeps the existing provider for an ambiguous sk- replacement', async () => {
    writeFixture([
      { label: 'alpha', key: KEY_A, provider: 'commandcode' },
      { label: 'beta', key: KEY_B, provider: 'commandcode' },
    ]);

    const code = await runKeysCommand(
      ['replace', 'alpha', '--key-stdin', '--no-probe'],
      opts({ input: stdinLine(KEY_AMBIGUOUS) }),
    );

    expect(code).toBe(0);
    expect(readKeys(configPath)[0]).toMatchObject({
      key: KEY_AMBIGUOUS,
      provider: 'commandcode',
    });
    expect(logs.join('\n')).not.toContain('replaced by');
  });

  it('refuses --provider that contradicts a definitive key prefix', async () => {
    writeFixture([
      { label: 'alpha', key: KEY_A, provider: 'opencode-go' },
      { label: 'beta', key: KEY_B, provider: 'commandcode' },
    ]);
    const before = sha256(configPath);

    const code = await runKeysCommand(
      [
        'replace', 'alpha',
        '--key-stdin', '--no-probe',
        '--provider', 'commandcode',
      ],
      opts({ input: stdinLine(KEY_NEW) }),
    );

    expect(code).toBe(1);
    expect(errors.join('\n')).toContain(
      '--provider commandcode contradicts the key prefix (oc_sk_ → opencode-go). Drop --provider or use the matching key.',
    );
    expect(sha256(configPath)).toBe(before);
    expect(output()).not.toContain(KEY_NEW);
  });

  it('refuses --provider that contradicts an added key prefix', async () => {
    writeFixture([{ label: 'alpha', key: KEY_A }]);
    const before = sha256(configPath);

    const code = await runKeysCommand(
      ['add', 'gamma', '--key-stdin', '--no-probe', '--provider', 'commandcode'],
      opts({ input: stdinLine(KEY_NEW) }),
    );

    expect(code).toBe(1);
    expect(errors.join('\n')).toContain(
      '--provider commandcode contradicts the key prefix (oc_sk_ → opencode-go)',
    );
    expect(sha256(configPath)).toBe(before);
    expect(output()).not.toContain(KEY_NEW);
  });

  it('rejects a replace for an unknown label without writing', async () => {
    writeFixture([{ label: 'alpha', key: KEY_A }]);
    const before = sha256(configPath);

    const code = await runKeysCommand(['replace', 'missing', '--key-stdin', '--no-probe'], opts({
      input: stdinLine(KEY_NEW),
    }));

    expect(code).toBe(1);
    expect(errors.join('\n')).toContain('No key labelled "missing"');
    expect(sha256(configPath)).toBe(before);
  });

  it('infers and persists a provider when the replaced entry had none', async () => {
    writeFixture([{ label: 'alpha', key: KEY_A }]);

    const code = await runKeysCommand(
      ['replace', 'alpha', '--key-stdin', '--no-probe'],
      opts({ input: stdinLine(KEY_NEW) }),
    );

    expect(code).toBe(0);
    expect(readKeys(configPath)[0]).toMatchObject({
      key: KEY_NEW,
      provider: 'opencode-go',
    });
  });

  // -------------------------------------------------------------------------
  // symlinks
  // -------------------------------------------------------------------------

  it.skipIf(process.platform === 'win32')(
    'rewrites the real target through absolute, relative and chained symlinks',
    async () => {
      for (const variant of ['absolute', 'relative', 'chained'] as const) {
        const caseDir = join(tempDir, variant);
        mkdirSync(join(caseDir, 'real'), { recursive: true });
        const target = join(caseDir, 'real', 'config.yaml');
        writeFileSync(
          target,
          fixtureYaml([
            { label: 'alpha', key: KEY_A },
            { label: 'beta', key: KEY_B },
          ]),
          'utf-8',
        );
        const firstLink = join(caseDir, 'link.yaml');
        if (variant === 'relative') {
          symlinkSync(join('real', 'config.yaml'), firstLink);
        } else {
          symlinkSync(target, firstLink);
        }
        const configLink = variant === 'chained' ? join(caseDir, 'chained.yaml') : firstLink;
        if (variant === 'chained') symlinkSync(firstLink, configLink);
        const links = [firstLink, configLink]
          .filter((path, index, all) => all.indexOf(path) === index);
        const beforeLinks = links.map((path) => readlinkSync(path));

        const code = await runKeysCommand(
          ['disable', 'alpha', '--config', configLink],
          { env: {}, platform: 'linux', allowTty: false, probeDaemon: async () => ({ ok: false }) },
        );

        expect(code).toBe(0);
        expect(readKeys(target)[0].enabled).toBe(false);
        expect(readFileSync(configLink, 'utf-8')).toBe(readFileSync(target, 'utf-8'));
        expect(lstatSync(firstLink).isSymbolicLink()).toBe(true);
        if (variant === 'chained') expect(lstatSync(configLink).isSymbolicLink()).toBe(true);
        expect(links.map((path) => readlinkSync(path))).toEqual(beforeLinks);
      }
    },
  );

  // -------------------------------------------------------------------------
  // output and diagnostics
  // -------------------------------------------------------------------------

  it('toggles the enabled flag as a pure document-node operation', () => {
    const node = parseDocument('label: x\nenabled: false\n').contents as YAMLMap;

    expect(setEnabledFlag(node, false)).toBe(false);
    expect(setEnabledFlag(node, true)).toBe(true);
    expect(node.get('enabled')).toBeUndefined();
    expect(setEnabledFlag(node, true)).toBe(false);
    expect(setEnabledFlag(node, false)).toBe(true);
    expect(node.get('enabled')).toBe(false);

    const keys = [{ node, label: 'x', key: KEY_A }];
    expect(findKeyNode(keys, 'x')?.label).toBe('x');
    expect(findKeyNode(keys, 'missing')).toBeUndefined();
    expect(() => assertUniqueLabel(keys, 'x')).toThrow(/already exists/);
    expect(() => assertUniqueLabel(keys, 'y')).not.toThrow();
  });

  it.skipIf(process.platform === 'win32')(
    'refuses a backup path that is a symlink instead of writing through it',
    async () => {
      writeFixture([
        { label: 'alpha', key: KEY_A },
        { label: 'beta', key: KEY_B },
      ]);
      const victim = join(tempDir, 'victim.txt');
      writeFileSync(victim, 'do-not-touch', 'utf-8');
      symlinkSync(victim, `${configPath}.backup`);
      const before = sha256(configPath);

      const code = await runKeysCommand(['rm', 'beta'], opts());

      expect(code).toBe(1);
      expect(errors.join('\n')).toContain('not a regular file');
      expect(sha256(configPath)).toBe(before);
      expect(readFileSync(victim, 'utf-8')).toBe('do-not-touch');
    },
  );

  it('probes the configured port by default and stays silent when nothing answers', async () => {
    writeFixture([
      { label: 'alpha', key: KEY_A },
      { label: 'beta', key: KEY_B },
    ]);
    const probed: number[] = [];

    const code = await runKeysCommand(['disable', 'beta'], {
      configPath,
      env: {},
      platform: 'linux',
      allowTty: false,
      probeDaemon: async (port) => {
        probed.push(port);
        return { ok: false };
      },
    });

    expect(code).toBe(0);
    expect(probed).toEqual([45999]);
    expect(logs.join('\n')).not.toContain('saros-proxy restart');
  });

  it('falls back to the default port when the config has none', async () => {
    writeFileSync(configPath, 'keys:\n  - label: alpha\n    key: ' + KEY_A + '\n', 'utf-8');
    const probed: number[] = [];

    const code = await runKeysCommand(['disable', 'alpha', '--force'], opts({
      probeDaemon: async (port) => {
        probed.push(port);
        return { ok: false };
      },
    }));

    expect(code).toBe(0);
    expect(probed).toEqual([DEFAULT_PORT]);
  });

  it('prints the restart reminder only when a daemon answers the configured port', async () => {
    writeFixture([{ label: 'alpha', key: KEY_A }]);

    expect(await runKeysCommand(['add', 'gamma', '--key-stdin', '--no-probe'], opts({
      input: stdinLine(KEY_NEW),
      probeDaemon: async () => ({ ok: true }),
    }))).toBe(0);
    expect(logs.join('\n')).toContain('saros-proxy restart');

    logs.length = 0;
    expect(await runKeysCommand(['add', 'delta', '--key-stdin', '--no-probe'], opts({
      input: stdinLine(KEY_C),
    }))).toBe(0);
    expect(logs.join('\n')).not.toContain('saros-proxy restart');
  });

  it('never prints a credential on any tested path', async () => {
    writeFixture([{ label: 'alpha', key: KEY_A }]);

    await runKeysCommand(['add', 'gamma', '--key-stdin', '--no-probe'], opts({
      input: stdinLine(KEY_NEW),
    }));
    await runKeysCommand(['add', 'gamma', '--key-stdin', '--no-probe'], opts({
      input: stdinLine(KEY_C),
    }));
    await runKeysCommand(['add', 'bad', '--key-stdin', '--no-probe'], opts({
      input: stdinLine('too-short'),
    }));
    await runKeysCommand(['add', 'min', '--key-stdin', '--no-probe'], opts({
      input: stdinLine(KEY_MIN),
    }));
    await runKeysCommand(['disable', KEY_C], opts());

    const everything = output();
    for (const secret of [KEY_A, KEY_NEW, KEY_C, KEY_MIN, 'too-short']) {
      expect(everything).not.toContain(secret);
    }
    expect(everything).toContain('[redacted-key]');
    expect(everything).toContain('oc_s...0004');
    expect(everything).toContain('oc_s...1234');
  });

  // -------------------------------------------------------------------------
  // argument and config errors
  // -------------------------------------------------------------------------

  it('reports missing config, malformed YAML and a missing keys list', async () => {
    expect(
      await runKeysCommand(['disable', 'alpha', '--config', join(tempDir, 'missing.yaml')], {}),
    ).toBe(1);
    expect(errors.join('\n')).toContain('not found');

    writeFileSync(configPath, 'keys: [unterminated\n', 'utf-8');
    expect(await runKeysCommand(['disable', 'alpha'], opts())).toBe(1);
    expect(errors.join('\n')).toContain('Could not parse');

    writeFileSync(configPath, 'port: 45999\n', 'utf-8');
    expect(await runKeysCommand(['disable', 'alpha'], opts())).toBe(1);
    expect(errors.join('\n')).toContain('no "keys" list');
  });

  it('resolves --config from process argv when no option is given', async () => {
    writeFixture([
      { label: 'alpha', key: KEY_A },
      { label: 'beta', key: KEY_B },
    ]);
    const originalArgv = [...process.argv];
    process.argv = ['node', 'saros-proxy', 'keys', 'disable', 'beta', '--config', configPath];
    try {
      expect(await runKeysCommand(['disable', 'beta'], {
        env: {},
        platform: 'linux',
        allowTty: false,
        probeDaemon: async () => ({ ok: false }),
      })).toBe(0);
    } finally {
      process.argv = originalArgv;
    }
    expect(process.argv).toEqual(originalArgv);
    expect(readKeys(configPath)[1].enabled).toBe(false);
  });

  it('redacts a key pasted into --provider', async () => {
    writeFixture([{ label: 'alpha', key: KEY_A }]);

    const code = await runKeysCommand(
      ['add', 'gamma', '--key-stdin', '--no-probe', '--provider', KEY_NEW],
      opts({ input: stdinLine(KEY_C) }),
    );

    expect(code).toBe(1);
    expect(errors.join('\n')).toContain('Unknown provider');
    expect(errors.join('\n')).toContain('[redacted-key]');
    expect(output()).not.toContain(KEY_NEW);
  });

  it('validates arguments and flags', async () => {
    writeFixture([{ label: 'alpha', key: KEY_A }]);

    expect(await runKeysCommand([], {})).toBe(1);
    expect(errors.join('\n')).toContain('Usage: saros-proxy keys encrypt');

    logs.length = 0;
    expect(await runKeysCommand(['help'], {})).toBe(0);
    expect(logs.join('\n')).toContain('keys add <label>');

    expect(await runKeysCommand(['add'], opts())).toBe(1);
    expect(errors.join('\n')).toContain('Usage: saros-proxy keys add <label>');

    expect(await runKeysCommand(['add', 'gamma', '--config'], opts())).toBe(1);
    expect(errors.join('\n')).toContain('needs a value');

    expect(await runKeysCommand(['add', 'gamma', '--bogus'], opts())).toBe(1);
    expect(errors.join('\n')).toContain('Unknown option --bogus');

    expect(await runKeysCommand(['add', 'gamma', '--force'], opts())).toBe(1);
    expect(errors.join('\n')).toContain('not valid for this command');

    expect(await runKeysCommand(
      ['add', 'gamma', '--key-stdin', '--no-probe', '--provider', 'nope'],
      opts({ input: stdinLine(KEY_NEW) }),
    )).toBe(1);
    expect(errors.join('\n')).toContain('Unknown provider');

    expect(await runKeysCommand(
      ['add', 'gamma', '--key-stdin', '--no-probe', '--plaintext', '--encrypt'],
      opts({ input: stdinLine(KEY_NEW) }),
    )).toBe(1);
    expect(errors.join('\n')).toContain('cannot be combined');
  });

  it('rejects an unexpected second positional on a lookup command', async () => {
    writeFixture([{ label: 'alpha', key: KEY_A }]);

    expect(await runKeysCommand(['disable', 'alpha', 'extra'], opts())).toBe(1);
    expect(errors.join('\n')).toContain('Unexpected argument');
  });
});
