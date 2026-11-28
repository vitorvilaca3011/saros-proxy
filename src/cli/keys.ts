/**
 * keys.ts — `saros-proxy keys encrypt|add|replace|enable|disable|rm`.
 *
 * Every subcommand rewrites config.yaml in place through `parseDocument`, so
 * comments and key order survive. The write path is always a fresh private
 * temp file renamed over the real target (symlinked dotfiles keep the link).
 *
 * Key material never comes from argv: `--key-stdin` reads the first stdin
 * line, otherwise a hidden TTY prompt asks for it. A key passed positionally
 * is a usage error. Output is always masked.
 */

import {
  chmodSync,
  chownSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import chalk from 'chalk';
import {
  isMap,
  isSeq,
  parseDocument,
  type Document,
  type YAMLMap,
  type YAMLSeq,
} from 'yaml';
import { resolveConfigPath } from '../config.js';
import { DEFAULT_PORT } from '../constants.js';
import { isValidApiKey, isValidPort } from '../validation.js';
import { maskKey } from '../logger.js';
import { redactErrorMessage, redactSecrets } from '../log-redact.js';
import { inferProvider } from '../providers/infer.js';
import { identifyKey, type KeyIdentification } from '../providers/index.js';
import type { ProviderId } from '../providers/types.js';
import { decryptValue, encryptValue, isEnvelope } from '../secrets/envelope.js';
import { isEncryptedKey } from '../key-encryption.js';
import {
  NO_SOURCE_MESSAGE,
  formatAttempts,
  isInteractive,
  promptHidden,
  readStdinLine,
  resolvePassphrase,
  type CommandRunner,
  type SecretSourceName,
  type SourceAttempt,
} from '../secrets/source.js';
import { probeProxyHealth } from './daemon.js';

export interface KeysCommandOptions {
  configPath?: string;
  passphrase?: string;
  allowTty?: boolean;
  noBackup?: boolean;
  input?: Readable & { isTTY?: boolean };
  output?: Writable;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  username?: string;
  run?: CommandRunner;
  dpapiPath?: string;
  /** Injected provider identification for tests; defaults to identifyKey. */
  identify?: (key: string) => Promise<KeyIdentification>;
  /** Injected daemon probe for tests; defaults to probeProxyHealth. */
  probeDaemon?: (port: number) => Promise<{ ok: boolean }>;
  /** Injected second TTY passphrase prompt for tests; defaults to promptHidden. */
  confirmPassphrase?: (question: string) => Promise<string | null>;
}

export interface KeyNode {
  node: YAMLMap;
  label: string;
  key: string;
}

interface KeyDocument {
  requestedPath: string;
  configPath: string;
  document: Document;
  sequence: YAMLSeq;
  keys: KeyNode[];
}

interface ParsedCommandArgs {
  config?: string;
  provider?: string;
  flags: Set<string>;
  positionals: string[];
}

interface ProviderChoice {
  label: string;
  provider: ProviderId;
  /** Existing provider contradicted by a definitive prefix on the new key. */
  repinnedFrom?: ProviderId;
}

interface DefinitivePrefix {
  prefix: string;
  provider: ProviderId;
}

const DEFINITIVE_PREFIXES: readonly DefinitivePrefix[] = [
  { prefix: 'oc_sk_', provider: 'opencode-go' },
  { prefix: 'user_', provider: 'commandcode' },
];

interface SealPlan {
  envelope: boolean;
  passphrase: string;
  source: EncryptPassphraseSource | null;
  /** The file already had envelopes, but this value was written raw. */
  downgrade: boolean;
  /** The seal came from --encrypt on a file that had no envelopes before. */
  sealedByFlag: boolean;
  legacy: boolean;
}

type EncryptPassphraseSource = SecretSourceName | 'option';

/**
 * The failure variant carries no secret-derived field: attempts are produced
 * by the resolver and are safe to print.
 */
type EncryptPassphraseResult =
  | { ok: true; value: string; source: EncryptPassphraseSource }
  | { ok: false; attempts: SourceAttempt[] };

class KeysCommandError extends Error {}

const KEY_VALUE_FLAGS: Record<string, true> = { '--config': true, '--provider': true };
const KEY_BOOL_FLAGS: Record<string, true> = {
  '--key-stdin': true,
  '--no-probe': true,
  '--plaintext': true,
  '--encrypt': true,
  '--force': true,
  '--no-backup': true,
};
const ADD_FLAGS = [
  '--config',
  '--provider',
  '--key-stdin',
  '--no-probe',
  '--plaintext',
  '--encrypt',
  '--no-backup',
];
const REPLACE_FLAGS = [...ADD_FLAGS];
const ENABLE_FLAGS = ['--config'];
const DISABLE_FLAGS = ['--config', '--force'];
const RM_FLAGS = ['--config', '--force', '--no-backup'];

// ---------------------------------------------------------------------------
// Command dispatch
// ---------------------------------------------------------------------------

export async function runKeysCommand(
  args: string[],
  options: KeysCommandOptions = {},
): Promise<number> {
  const [subcommand, ...rest] = args;
  try {
    switch (subcommand) {
      case 'encrypt':
        return await encryptConfigFile({ ...options, ...parseKeysArgs(rest) });
      case 'add':
        return await runAdd(rest, options);
      case 'replace':
        return await runReplace(rest, options);
      case 'enable':
        return await runToggle(rest, options, true);
      case 'disable':
        return await runToggle(rest, options, false);
      case 'rm':
        return await runRemove(rest, options);
      case 'help':
        console.log(keyUsage());
        return 0;
      default:
        console.error(keyUsage());
        return 1;
    }
  } catch (err) {
    if (err instanceof KeysCommandError) {
      console.error(chalk.red(`✗ ${err.message}`));
      return 1;
    }
    throw err;
  }
}

function keyUsage(): string {
  return [
    'Usage: saros-proxy keys encrypt [--config <path>] [--no-backup]',
    '       saros-proxy keys add <label> [--provider <p>] [--key-stdin] [--no-probe] [--plaintext|--encrypt] [--no-backup] [--config <path>]',
    '       saros-proxy keys replace <label> [--provider <p>] [--key-stdin] [--no-probe] [--plaintext|--encrypt] [--no-backup] [--config <path>]',
    '       saros-proxy keys disable <label> [--force] [--config <path>]',
    '       saros-proxy keys enable <label> [--config <path>]',
    '       saros-proxy keys rm <label> [--force] [--no-backup] [--config <path>]',
    '',
    'The key is never accepted as an argument: pipe it as the first stdin line',
    'with --key-stdin, or run the command in a terminal for a hidden prompt.',
  ].join('\n');
}

// ---------------------------------------------------------------------------
// add / replace
// ---------------------------------------------------------------------------

async function runAdd(args: string[], options: KeysCommandOptions): Promise<number> {
  const parsed = parseCommandArgs(args, ADD_FLAGS);
  const label = labelFrom(parsed.positionals, 'add');
  const doc = loadKeyDocument(requestedConfigPath(parsed, options), true);
  assertUniqueLabel(doc.keys, label);

  const secret = await acquireSecret(parsed, options);
  const chosen = await chooseProvider({
    secret,
    label,
    requested: explicitProvider(parsed.provider),
    noProbe: parsed.flags.has('--no-probe'),
    options,
  });
  const plan = await planSeal({
    keys: doc.keys,
    plaintext: parsed.flags.has('--plaintext'),
    encrypt: parsed.flags.has('--encrypt'),
    options,
  });
  appendKeyNode(doc.document, doc.sequence, {
    label,
    key: sealValue(secret, label, plan),
    provider: chosen.provider,
  });
  const noBackup = backupSuppressed(parsed, options);
  const backupPath = persistDocument(doc, plan.sealedByFlag && !noBackup);

  console.log(chalk.green(`✓ Added key "${safeLabel(label)}" to ${doc.requestedPath}.`));
  printKeyDetails(secret, chosen.provider, plan);
  printSealFlagWarning(plan);
  printLegacyWarning(plan);
  if (!plan.envelope) printPlaintextWarning(doc.requestedPath, plan);
  if (plan.sealedByFlag) printBackup(backupPath, doc.configPath, noBackup);
  await printRestartHint(doc.document, options);
  return 0;
}

async function runReplace(args: string[], options: KeysCommandOptions): Promise<number> {
  const parsed = parseCommandArgs(args, REPLACE_FLAGS);
  const label = labelFrom(parsed.positionals, 'replace');
  const doc = loadKeyDocument(requestedConfigPath(parsed, options), false);
  const entry = requireKeyNode(doc.keys, label);

  const secret = await acquireSecret(parsed, options);
  const chosen = await chooseProvider({
    secret,
    label,
    requested: explicitProvider(parsed.provider),
    existing: nodeProvider(entry.node),
    noProbe: parsed.flags.has('--no-probe'),
    options,
  });
  const plan = await planSeal({
    keys: doc.keys,
    plaintext: parsed.flags.has('--plaintext'),
    encrypt: parsed.flags.has('--encrypt'),
    options,
  });
  writeKeyNode(entry.node, sealValue(secret, label, plan), chosen.provider);
  const noBackup = backupSuppressed(parsed, options);
  const backupPath = persistDocument(doc, !noBackup);

  console.log(chalk.green(`✓ Replaced key "${safeLabel(label)}" in ${doc.requestedPath}.`));
  printKeyDetails(secret, chosen.provider, plan);
  printProviderRepinWarning(chosen);
  printSealFlagWarning(plan);
  printLegacyWarning(plan);
  if (!plan.envelope) printPlaintextWarning(doc.requestedPath, plan);
  printBackup(backupPath, doc.configPath, noBackup);
  await printRestartHint(doc.document, options);
  return 0;
}

// ---------------------------------------------------------------------------
// enable / disable / rm
// ---------------------------------------------------------------------------

async function runToggle(
  args: string[],
  options: KeysCommandOptions,
  enabled: boolean,
): Promise<number> {
  const command = enabled ? 'enable' : 'disable';
  const parsed = parseCommandArgs(args, enabled ? ENABLE_FLAGS : DISABLE_FLAGS);
  const label = labelFrom(parsed.positionals, command);
  const doc = loadKeyDocument(requestedConfigPath(parsed, options), false);
  const entry = requireKeyNode(doc.keys, label);

  if (keyEnabled(entry.node) === enabled) {
    console.log(chalk.green(`✓ Key "${safeLabel(label)}" is already ${command}d — nothing to do.`));
    return 0;
  }
  if (!enabled) {
    assertCanDisable(doc.keys, entry, parsed.flags.has('--force'));
  }
  setEnabledFlag(entry.node, enabled);
  persistDocument(doc, false);

  console.log(
    chalk.green(`✓ ${enabled ? 'Enabled' : 'Disabled'} key "${safeLabel(label)}" in ${doc.requestedPath}.`),
  );
  await printRestartHint(doc.document, options);
  return 0;
}

async function runRemove(args: string[], options: KeysCommandOptions): Promise<number> {
  const parsed = parseCommandArgs(args, RM_FLAGS);
  const label = labelFrom(parsed.positionals, 'rm');
  const doc = loadKeyDocument(requestedConfigPath(parsed, options), false);
  const entry = requireKeyNode(doc.keys, label);
  assertCanRemove(doc.keys, entry, parsed.flags.has('--force'));

  const index = doc.sequence.items.indexOf(entry.node);
  doc.sequence.items.splice(index, 1);
  const noBackup = backupSuppressed(parsed, options);
  const backupPath = persistDocument(doc, !noBackup);

  console.log(chalk.green(`✓ Removed key "${safeLabel(label)}" from ${doc.requestedPath}.`));
  printBackup(backupPath, doc.configPath, noBackup);
  await printRestartHint(doc.document, options);
  return 0;
}

// ---------------------------------------------------------------------------
// Pure document helpers (exported for branch coverage in units)
// ---------------------------------------------------------------------------

export function findKeyNode(keys: KeyNode[], label: string): KeyNode | undefined {
  return keys.find((entry) => entry.label === label);
}

/** Labels are operator text; redact anything credential-shaped before printing. */
function safeLabel(label: string): string {
  return redactSecrets(label);
}

export function assertUniqueLabel(keys: KeyNode[], label: string): void {
  if (findKeyNode(keys, label) === undefined) return;
  throw new KeysCommandError(
    `A key labelled "${safeLabel(label)}" already exists — use \`saros-proxy keys replace ${safeLabel(label)}\` to rotate it, or choose another label.`,
  );
}

/**
 * Set or clear the boolean on one node. Absent means enabled, so enabling
 * removes the property instead of writing a redundant `enabled: true`.
 * Returns false when the node already had the requested state.
 */
export function setEnabledFlag(node: YAMLMap, enabled: boolean): boolean {
  if (keyEnabled(node) === enabled) return false;
  if (enabled) {
    node.delete('enabled');
  } else {
    node.set('enabled', false);
  }
  return true;
}

// ---------------------------------------------------------------------------
// Selection and input
// ---------------------------------------------------------------------------

function parseCommandArgs(args: string[], allowed: readonly string[]): ParsedCommandArgs {
  const parsed: ParsedCommandArgs = { flags: new Set(), positionals: [] };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith('--')) {
      parsed.positionals.push(arg);
      continue;
    }
    if (!(arg in KEY_VALUE_FLAGS) && !(arg in KEY_BOOL_FLAGS)) {
      throw new KeysCommandError(`Unknown option ${arg}. Run \`saros-proxy keys help\`.`);
    }
    if (!allowed.includes(arg)) {
      throw new KeysCommandError(`Option ${arg} is not valid for this command.`);
    }
    if (arg in KEY_VALUE_FLAGS) {
      const value = args[i + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new KeysCommandError(`Option ${arg} needs a value.`);
      }
      if (arg === '--config') parsed.config = value;
      else parsed.provider = value;
      i++;
    } else {
      parsed.flags.add(arg);
    }
  }
  return parsed;
}

function labelFrom(positionals: string[], command: string): string {
  const [label, ...extra] = positionals;
  if (label === undefined || label.trim().length === 0) {
    throw new KeysCommandError(`Usage: saros-proxy keys ${command} <label> [options]`);
  }
  if (extra.length > 0) {
    throw new KeysCommandError(
      command === 'add' || command === 'replace'
        ? 'API keys are never accepted as arguments: pipe the key as the first stdin line with --key-stdin, or run the command in a terminal to be prompted.'
        : 'Unexpected argument after the label. Run `saros-proxy keys help`.',
    );
  }
  return label.trim();
}

function requestedConfigPath(parsed: ParsedCommandArgs, options: KeysCommandOptions): string {
  return parsed.config ?? options.configPath ?? resolveConfigPath();
}

function backupSuppressed(parsed: ParsedCommandArgs, options: KeysCommandOptions): boolean {
  return parsed.flags.has('--no-backup') || options.noBackup === true;
}

function explicitProvider(value: string | undefined): ProviderId | undefined {
  if (value === undefined) return undefined;
  if (value === 'opencode-go' || value === 'commandcode') return value;
  throw new KeysCommandError(
    `Unknown provider "${redactSecrets(value)}" — use opencode-go or commandcode.`,
  );
}

function nodeProvider(node: YAMLMap): ProviderId | undefined {
  const value = node.get('provider');
  return value === 'opencode-go' || value === 'commandcode' ? value : undefined;
}

function keyEnabled(node: YAMLMap): boolean {
  return node.get('enabled') !== false;
}

function enabledKeyCount(keys: KeyNode[]): number {
  return keys.filter((entry) => keyEnabled(entry.node)).length;
}

async function acquireSecret(
  parsed: ParsedCommandArgs,
  options: KeysCommandOptions,
): Promise<string> {
  const input = options.input ?? process.stdin;
  if (parsed.flags.has('--key-stdin')) {
    const line = await readStdinLine(input);
    return requireSecretValue(line, 'No API key on stdin. Pipe it as the first line and re-run.');
  }
  if (!isInteractive(input)) {
    throw new KeysCommandError(
      'No API key input channel: pipe the key as the first stdin line with --key-stdin, or run the command in a terminal to be prompted. Keys are never accepted as arguments.',
    );
  }
  const prompted = await promptHidden({ input, output: options.output, question: 'API key: ' });
  return requireSecretValue(prompted, 'No API key entered. Nothing was written.');
}

function requireSecretValue(value: string | null, message: string): string {
  const secret = value?.trim() ?? '';
  if (secret.length === 0) throw new KeysCommandError(message);
  if (!isValidApiKey(secret)) {
    throw new KeysCommandError(
      'Not a valid API key: it must be at least 20 characters and start with oc_sk_, sk- or user_. Nothing was written.',
    );
  }
  return secret;
}

async function chooseProvider(choice: {
  secret: string;
  label: string;
  requested?: ProviderId;
  existing?: ProviderId;
  noProbe: boolean;
  options: KeysCommandOptions;
}): Promise<ProviderChoice> {
  const fromPrefix = definitivePrefix(choice.secret);
  if (choice.requested) {
    if (fromPrefix !== undefined && fromPrefix.provider !== choice.requested) {
      throw new KeysCommandError(
        `--provider ${choice.requested} contradicts the key prefix (${fromPrefix.prefix} → ${fromPrefix.provider}). Drop --provider or use the matching key.`,
      );
    }
    return { label: choice.label, provider: choice.requested };
  }
  if (choice.existing) {
    if (fromPrefix === undefined || fromPrefix.provider === choice.existing) {
      return { label: choice.label, provider: choice.existing };
    }
    return {
      label: choice.label,
      provider: fromPrefix.provider,
      repinnedFrom: choice.existing,
    };
  }
  if (choice.noProbe) {
    return {
      label: choice.label,
      provider: inferProvider({ label: choice.label, key: choice.secret }),
    };
  }
  const identification = await identifySafely(choice.secret, choice.options);
  if (identification.provider) {
    return { label: choice.label, provider: identification.provider };
  }
  throw new KeysCommandError(
    `Could not identify the provider for "${safeLabel(choice.label)}" (${identification.confidence}) — nothing was written. ` +
      'Pass --provider opencode-go|commandcode, or --no-probe to accept the prefix inference.',
  );
}

/**
 * `oc_sk_` and `user_` are minted by one provider each, so the prefix is
 * authoritative even when the node carries another provider. `sk-` is shared
 * between providers and must not override the configured routing.
 */
function definitivePrefix(secret: string): DefinitivePrefix | undefined {
  return DEFINITIVE_PREFIXES.find((entry) => secret.startsWith(entry.prefix));
}

async function identifySafely(
  secret: string,
  options: KeysCommandOptions,
): Promise<KeyIdentification> {
  try {
    return await (options.identify ?? identifyKey)(secret);
  } catch {
    return { provider: null, confidence: 'unknown', attempts: [] };
  }
}

// ---------------------------------------------------------------------------
// Encryption posture
// ---------------------------------------------------------------------------

async function planSeal(params: {
  keys: KeyNode[];
  plaintext: boolean;
  encrypt: boolean;
  options: KeysCommandOptions;
}): Promise<SealPlan> {
  if (params.plaintext && params.encrypt) {
    throw new KeysCommandError('--plaintext and --encrypt cannot be combined.');
  }
  const hasEnvelopeValue = params.keys.some((entry) => isEnvelope(entry.key));
  const legacy = params.keys.some((entry) => isEncryptedKey(entry.key));
  const envelope = !params.plaintext && (hasEnvelopeValue || params.encrypt);
  if (!envelope) {
    return {
      envelope,
      passphrase: '',
      source: null,
      downgrade: hasEnvelopeValue,
      sealedByFlag: false,
      legacy,
    };
  }

  const resolved = await resolveEncryptPassphrase(params.options);
  if (!resolved.ok) {
    throw new KeysCommandError(
      `No passphrase source available.\n${NO_SOURCE_MESSAGE}\nAttempts:\n${formatAttempts(resolved.attempts)}`,
    );
  }
  const sealedByFlag = !hasEnvelopeValue;
  if (sealedByFlag && resolved.source === 'tty') {
    await confirmTtyPassphrase(resolved.value, params.options);
  }
  assertPassphraseOpensKeys(hasEnvelopeValue, params.keys, resolved.value);
  return {
    envelope,
    passphrase: resolved.value,
    source: resolved.source,
    downgrade: false,
    sealedByFlag,
    legacy,
  };
}

/**
 * A typo in the first TTY passphrase would seal a value no later boot can
 * open, and the daemon has no terminal to prompt for a retry.
 */
async function confirmTtyPassphrase(
  passphrase: string,
  options: KeysCommandOptions,
): Promise<void> {
  const prompt =
    options.confirmPassphrase ??
    ((question: string) =>
      promptHidden({ input: options.input, output: options.output, question }));
  const again = await prompt('Confirm passphrase: ');
  if (again === passphrase) return;
  throw new KeysCommandError('The passphrases do not match — nothing was written.');
}

/**
 * An envelope sealed with the wrong passphrase still parses; the failure would
 * only surface on the next boot, where it aborts the whole config. Verify
 * against an existing entry before writing.
 */
function assertPassphraseOpensKeys(
  hasEnvelopeValue: boolean,
  keys: KeyNode[],
  passphrase: string,
): void {
  if (!hasEnvelopeValue) return;
  const sealed = keys.find((entry) => isEnvelope(entry.key)) as KeyNode;
  const opened = decryptValue(sealed.key, passphrase, sealed.label);
  if (opened.ok) return;
  if (opened.error.code === 'corrupt' || opened.error.code === 'unsupported-version') {
    throw new KeysCommandError(
      `The envelope for "${safeLabel(sealed.label)}" is damaged (${opened.error.code}) — it cannot be opened with any passphrase. Nothing was written.`,
    );
  }
  throw new KeysCommandError(
    'The passphrase does not open the keys already in this config — nothing was written. ' +
      'Check SAROS_PASSPHRASE or run `saros-proxy secret status`.',
  );
}

function sealValue(secret: string, label: string, plan: SealPlan): string {
  if (!plan.envelope) return secret;
  try {
    return encryptValue(secret, plan.passphrase, label);
  } catch (err) {
    throw new KeysCommandError(`Could not encrypt the key: ${redactErrorMessage(err)}`);
  }
}

// ---------------------------------------------------------------------------
// Config document IO
// ---------------------------------------------------------------------------

function loadKeyDocument(requestedPath: string, createMissingKeys: boolean): KeyDocument {
  if (!existsSync(requestedPath)) {
    throw new KeysCommandError(`Config file not found: ${requestedPath}`);
  }
  let configPath: string;
  let document: Document;
  try {
    configPath = realpathSync(requestedPath);
    document = parseDocument(readFileSync(configPath, 'utf-8'));
  } catch (err) {
    throw new KeysCommandError(`Could not parse ${requestedPath}: ${redactErrorMessage(err)}`);
  }
  if (document.errors.length > 0) {
    throw new KeysCommandError(
      `Could not parse ${requestedPath}: ${document.errors
        .map((error) => redactErrorMessage(error))
        .join('; ')}`,
    );
  }
  const sequence = keysSequence(document, createMissingKeys);
  return { requestedPath, configPath, document, sequence, keys: collectKeys(sequence) };
}

function keysSequence(document: Document, createMissingKeys: boolean): YAMLSeq {
  const current = document.get('keys');
  if (isSeq(current)) return current;
  if ((current === undefined || current === null) && createMissingKeys) {
    const fresh = document.createNode([]) as YAMLSeq;
    document.set('keys', fresh);
    return fresh;
  }
  throw new KeysCommandError('config.yaml has no "keys" list');
}

function appendKeyNode(
  document: Document,
  sequence: YAMLSeq,
  entry: { label: string; key: string; provider: ProviderId },
): void {
  sequence.add(document.createNode(entry));
}

/**
 * Write the provider before the ciphertext: after sealing, the prefix that
 * inference needs is gone, so the explicit field is the only routing record.
 */
function writeKeyNode(node: YAMLMap, key: string, provider: ProviderId): void {
  node.set('provider', provider);
  node.set('key', key);
}

function requireKeyNode(keys: KeyNode[], label: string): KeyNode {
  const matches = keys.filter((entry) => entry.label === label);
  if (matches.length > 1) {
    const indices = keys
      .map((entry, index) => (entry.label === label ? `keys[${index}]` : null))
      .filter((value): value is string => value !== null)
      .join(', ');
    const occurrence = matches.length === 2 ? 'twice' : `${matches.length} times`;
    throw new KeysCommandError(
      `"${safeLabel(label)}" appears ${occurrence} (${indices}) — fix the config by hand before removing or disabling it`,
    );
  }
  const entry = matches[0];
  if (entry === undefined) {
    throw new KeysCommandError(
      `No key labelled "${safeLabel(label)}". Run \`saros-proxy\` to list the configured labels.`,
    );
  }
  return entry;
}

function lastKeyError(entry: KeyNode, action: string): KeysCommandError {
  return new KeysCommandError(
    `${action} "${safeLabel(entry.label)}" would leave no enabled API keys — the next boot would fail with ` +
      '"No valid API keys configured". Re-run with --force to do it anyway.',
  );
}

/** Removing the last enabled key leaves the pool unusable, whatever nodes remain. */
function assertCanRemove(keys: KeyNode[], entry: KeyNode, force: boolean): void {
  if (force) return;
  const remaining = enabledKeyCount(keys) - (keyEnabled(entry.node) ? 1 : 0);
  if (remaining > 0) return;
  throw lastKeyError(entry, 'Removing');
}

/** Disabling the only enabled key leaves the pool unusable even with nodes left. */
function assertCanDisable(keys: KeyNode[], entry: KeyNode, force: boolean): void {
  if (force || !keyEnabled(entry.node) || enabledKeyCount(keys) > 1) return;
  throw lastKeyError(entry, 'Disabling');
}

function persistDocument(doc: KeyDocument, backup: boolean): string | null {
  try {
    const content = doc.document.toString();
    const backupPath = backup ? backupConfig(doc.configPath) : null;
    writeConfig(doc.configPath, content);
    return backupPath;
  } catch (err) {
    if (err instanceof KeysCommandError) throw err;
    throw new KeysCommandError(
      `Could not rewrite ${doc.requestedPath}: ${redactErrorMessage(err)}`,
    );
  }
}

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

function printKeyDetails(secret: string, provider: ProviderId, plan: SealPlan): void {
  console.log(chalk.dim(`  Key: ${maskKey(secret)}`));
  console.log(chalk.dim(`  Provider: ${provider}`));
  console.log(chalk.dim(`  Value: ${plan.envelope ? 'enc:v1 envelope' : 'plaintext'}`));
  if (plan.source !== null) {
    console.log(chalk.dim(`  Passphrase source: ${sourceLabel(plan.source)}`));
  }
}

function sourceLabel(source: EncryptPassphraseSource): string {
  switch (source) {
    case 'env':
      return 'SAROS_PASSPHRASE';
    case 'store':
      return 'OS secret store';
    case 'tty':
      return 'terminal prompt';
    case 'option':
      return 'provided passphrase';
  }
}

/**
 * `--encrypt` on an all-plaintext file seals one value, not the file: boot
 * then sees an envelope and requires a passphrase source for the whole config.
 */
function printSealFlagWarning(plan: SealPlan): void {
  if (!plan.sealedByFlag) return;
  console.log(
    chalk.yellow(
      '  Warning: this config now requires a passphrase source to boot (SAROS_PASSPHRASE, the OS secret store, or a TTY prompt). Run `saros-proxy keys encrypt` to seal the remaining keys.',
    ),
  );
}

function printProviderRepinWarning(choice: ProviderChoice): void {
  if (choice.repinnedFrom === undefined) return;
  console.log(
    chalk.yellow(
      `  Provider "${safeLabel(choice.label)}": former provider ${choice.repinnedFrom} replaced by ${choice.provider}, inferred from the key prefix.`,
    ),
  );
}

function printLegacyWarning(plan: SealPlan): void {
  if (!plan.legacy) return;
  console.log(
    chalk.yellow(
      '  This config also has legacy enc:scrypt keys, which still need OPENCODE_GO_ENCRYPTION_KEY.',
    ),
  );
}

function printPlaintextWarning(configPath: string, plan: SealPlan): void {
  console.log(chalk.yellow(`  Warning: the key was written in plaintext to ${configPath}.`));
  if (plan.downgrade) {
    console.log(
      chalk.yellow(
        '  Downgrade: the other keys stay sealed, so the file is no longer fully protected at rest. Run `saros-proxy keys encrypt` to close it.',
      ),
    );
  } else {
    console.log(
      chalk.yellow(
        '  The proxy warns with security.plaintext-keys at boot. Run `saros-proxy keys encrypt` to seal every key.',
      ),
    );
  }
}

function printBackup(backupPath: string | null, configPath: string, noBackup: boolean): void {
  if (noBackup) {
    console.log(chalk.dim('  No backup written (--no-backup).'));
    return;
  }
  if (backupPath !== null) {
    console.log(chalk.dim(`  Backup: ${backupPath} (mode 0600)`));
    return;
  }
  console.log(chalk.dim(`  Existing backup kept: ${configPath}.backup`));
}

/** A restart drops in-flight requests, so the operator decides when. */
async function printRestartHint(
  document: Document,
  options: KeysCommandOptions,
): Promise<void> {
  const port = configuredPort(document);
  const probe = options.probeDaemon ?? probeProxyHealth;
  const health = await probe(port);
  if (!health.ok) return;
  console.log(
    chalk.cyan(`  Run \`saros-proxy restart\` to apply the change (daemon on port ${port}).`),
  );
}

function configuredPort(document: Document): number {
  const value = document.get('port');
  return isValidPort(value) ? value : DEFAULT_PORT;
}

// ---------------------------------------------------------------------------
// Existing `keys encrypt` implementation
// ---------------------------------------------------------------------------

/**
 * `keys encrypt` hides the prefix, so the provider the prefix proves must be
 * persisted. An explicit `sk-` provider stays as configured.
 */
function alignProviderBeforeEncrypt(entry: KeyNode): ProviderChoice | undefined {
  const stored = nodeProvider(entry.node);
  const fromPrefix = definitivePrefix(entry.key);
  if (stored === undefined) {
    entry.node.set('provider', inferProvider({ label: entry.label, key: entry.key }));
    return undefined;
  }
  if (fromPrefix === undefined || fromPrefix.provider === stored) return undefined;
  entry.node.set('provider', fromPrefix.provider);
  return {
    label: entry.label,
    provider: fromPrefix.provider,
    repinnedFrom: stored,
  };
}

function collectKeys(sequence: unknown): KeyNode[] {
  if (!isSeq(sequence)) throw new KeysCommandError('config.yaml has no "keys" list');
  return sequence.items.map((item, index) => {
    if (!isMap(item)) throw new KeysCommandError(`keys[${index}] is not a mapping`);
    const label = item.get('label');
    const key = item.get('key');
    if (typeof label !== 'string' || label.length === 0) {
      throw new KeysCommandError(`keys[${index}] has no string "label"`);
    }
    if (typeof key !== 'string' || key.length === 0) {
      throw new KeysCommandError(`keys[${index}] ("${safeLabel(label)}") has no string "key"`);
    }
    return { node: item, label, key };
  });
}

/**
 * Copy the config once, refusing to follow a pre-created symlink at the backup
 * path (`wx` fails with EEXIST instead of writing through). The mode is set at
 * creation, so the copy never exists with wider permissions.
 */
function backupConfig(configPath: string): string | null {
  const backupPath = `${configPath}.backup`;
  try {
    writeFileSync(backupPath, readFileSync(configPath), { flag: 'wx', mode: 0o600 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    if (!lstatSync(backupPath).isFile()) {
      throw new KeysCommandError(
        `Refusing to use ${backupPath} as the backup: it exists and is not a regular file`,
      );
    }
    return null;
  }
  return backupPath;
}

/**
 * Write through an unpredictable temp file created inside a fresh private
 * directory, opened with `wx` so an existing path can never capture the
 * plaintext. Renaming over the real target keeps symlinked configs intact and
 * the target's mode/owner, so a root-run edit does not lock the daemon out.
 */
function writeConfig(configPath: string, content: string): void {
  const target = statSync(configPath);
  const directory = mkdtempSync(join(dirname(configPath), `.${basename(configPath)}.tmp-`));
  const temporary = join(directory, basename(configPath));
  try {
    writeFileSync(temporary, content, { encoding: 'utf-8', mode: 0o600, flag: 'wx' });
    chmodSync(temporary, target.mode & 0o777);
    if (process.getuid?.() === 0) {
      chownSync(temporary, target.uid, target.gid);
    }
    renameSync(temporary, configPath);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

async function resolveEncryptPassphrase(
  options: KeysCommandOptions,
): Promise<EncryptPassphraseResult> {
  if (options.passphrase !== undefined && options.passphrase.length > 0) {
    return { ok: true, value: options.passphrase, source: 'option' };
  }
  const resolved = await resolvePassphrase({
    allowTty: options.allowTty ?? true,
    env: options.env,
    input: options.input,
    output: options.output,
    platform: options.platform,
    username: options.username,
    run: options.run,
    dpapiPath: options.dpapiPath,
  });
  return resolved.ok
    ? { ok: true, value: resolved.value, source: resolved.source }
    : { ok: false, attempts: resolved.attempts };
}

/** Encrypt one already-parsed config document; exported for tests. */
export async function encryptConfigFile(options: KeysCommandOptions = {}): Promise<number> {
  const requestedPath = options.configPath ?? resolveConfigPath();
  if (!existsSync(requestedPath)) {
    console.error(chalk.red(`✗ Config file not found: ${requestedPath}`));
    return 1;
  }

  // A dotfile-managed config is usually a symlink; rewriting the link would
  // leave the real target (the file the proxy reads) in plaintext.
  let configPath: string;
  let document;
  try {
    configPath = realpathSync(requestedPath);
    document = parseDocument(readFileSync(configPath, 'utf-8'));
    if (document.errors.length > 0) {
      throw new KeysCommandError(
        document.errors.map((error) => redactErrorMessage(error)).join('; '),
      );
    }
  } catch (err) {
    console.error(
      chalk.red(`✗ Could not parse ${requestedPath}: ${redactErrorMessage(err)}`),
    );
    return 1;
  }

  let keys: KeyNode[];
  try {
    keys = collectKeys(document.get('keys'));
  } catch (err) {
    console.error(chalk.red(`✗ ${redactErrorMessage(err)}`));
    return 1;
  }

  const plaintext = keys.filter(
    (entry) => !isEnvelope(entry.key) && !isEncryptedKey(entry.key),
  );
  if (plaintext.length === 0) {
    console.log(chalk.green('✓ Nothing to encrypt — every key is already an enc: value.'));
    return 0;
  }

  const resolved = await resolveEncryptPassphrase(options);
  if (!resolved.ok) {
    console.error(
      chalk.red('✗ No passphrase source available.\n') +
        NO_SOURCE_MESSAGE +
        `\nAttempts:\n${formatAttempts(resolved.attempts)}`,
    );
    return 1;
  }

  const hasEnvelopeValue = keys.some((entry) => isEnvelope(entry.key));
  try {
    if (!hasEnvelopeValue && resolved.source === 'tty') {
      await confirmTtyPassphrase(resolved.value, options);
    }
    assertPassphraseOpensKeys(hasEnvelopeValue, keys, resolved.value);
  } catch (err) {
    console.error(chalk.red(`✗ ${redactErrorMessage(err)}`));
    return 1;
  }

  const repins: ProviderChoice[] = [];
  for (const entry of plaintext) {
    const repin = alignProviderBeforeEncrypt(entry);
    if (repin !== undefined) repins.push(repin);
    entry.node.set('key', encryptValue(entry.key, resolved.value, entry.label));
  }

  const legacy = keys.filter((entry) => isEncryptedKey(entry.key)).length;
  let backupPath: string | null = null;
  try {
    const content = document.toString();
    if (options.noBackup !== true) backupPath = backupConfig(configPath);
    writeConfig(configPath, content);
  } catch (err) {
    console.error(chalk.red(`✗ Could not rewrite ${requestedPath}: ${redactErrorMessage(err)}`));
    return 1;
  }

  console.log(
    chalk.green(`✓ Encrypted ${plaintext.length} key(s) in ${requestedPath}.`),
  );
  for (const repin of repins) printProviderRepinWarning(repin);
  if (options.noBackup === true) {
    console.log(chalk.dim('  No backup written (--no-backup); the old plaintext file is gone.'));
  } else if (backupPath) {
    console.log(
      chalk.dim(
        `  Backup: ${backupPath} (mode 0600, PLAINTEXT — delete after the first successful boot)`,
      ),
    );
  } else {
    console.log(
      chalk.dim(
        `  Existing backup kept: ${configPath}.backup (PLAINTEXT — delete after the first successful boot)`,
      ),
    );
  }
  if (legacy > 0) {
    console.log(
      chalk.yellow(
        `  ${legacy} legacy enc:scrypt key(s) left untouched — set OPENCODE_GO_ENCRYPTION_KEY to keep using them, or replace them with plaintext and re-run.`,
      ),
    );
  }
  return 0;
}

export function parseKeysArgs(args: string[]): KeysCommandOptions {
  const options: KeysCommandOptions = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--config' && args[i + 1]) {
      options.configPath = args[++i];
    } else if (args[i] === '--no-backup') {
      options.noBackup = true;
    }
  }
  return options;
}
