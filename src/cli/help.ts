/**
 * help.ts — Help text for the Saros proxy CLI.
 *
 * Extracted from index.ts so importing it does not trigger the
 * entire module graph (config loading, server setup, etc.).
 */

export function printHelp(): void {
  console.log(`Usage: saros-proxy [command] [options]

Commands:
  (no command)                                 Show overview (status, harnesses, API keys)
  serve [--port <port>] [--config <path>]      Run the proxy in the foreground
  start [--port <port>] [--config <path>]   Start the proxy daemon
  stop                                       Stop the proxy daemon
  restart [--port <port>] [--config <path>]  Restart the proxy daemon
  status                                     Check daemon status
  setup                                      Run interactive setup wizard
  sync-models                                Sync new models from upstream into enabled harnesses
  sync-upstream                              Deprecated alias for sync-models
  configharness [omp|ohmypi] [pi] [oc|opencode] [dsh]  Enable and configure harnesses (--remove <h> / --clear to disable)
  probe [--list|--models] [--model <id>]     List the likely models and exit 1 without a model (--list: exit 0); --model/[id] proves the harnesses; --port <port> overrides the config
  probe-models [model-id]                    Test model capabilities (liveness, reasoning, tools)
  usage                                      Show per-key quota usage and most-used models
  update [--check] [--yes] [--force]         Update a global npm, pnpm or yarn install and restart the proxy
  secret set                                 Store the encryption passphrase in the OS secret store
  secret status                              Show which passphrase source would be used
  keys encrypt [--config <path>] [--no-backup]  Encrypt plaintext keys (backup is a copy of the file before sealing; --no-backup skips it)
  keys add <label> [--provider <p>] [--key-stdin] [--no-probe] [--plaintext|--encrypt] [--no-backup] [--config <path>]  Append a key (sealed when the config is encrypted)
  keys replace <label> [--provider <p>] [--key-stdin] [--no-probe] [--plaintext|--encrypt] [--no-backup] [--config <path>]  Rotate a key in place (enabled kept; provider follows a definitive prefix or --provider)
  keys disable <label> [--force] [--config <path>]  Toggle "enabled" without decrypting or backing up
  keys enable <label> [--config <path>]      Re-enable a retired key
  keys rm <label> [--force] [--no-backup] [--config <path>]  Delete a key (backup once; --force ignores the last-key guard)
  autostart install [--method <method>]      Install autostart
  autostart uninstall [--method <method>]    Uninstall autostart
  autostart status [--method <method>]       Check autostart status
  help                                       Show this help message

Autostart methods:
  systemd                                    Linux systemd --user unit (default on Linux)
  vbs, registry                              Windows Startup folder script / HKCU Run key
  auto                                       Platform default (Linux: systemd; Windows: AV-aware)

Options:
  --version, -v                              Show version number`);
}
