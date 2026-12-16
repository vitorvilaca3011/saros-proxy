# Usage

Request shapes, daemon control and model sync. Provider pins and the differences between the two
upstreams live in [Providers](providers.md).

## Basic: YAML config

```bash
# Create config.yaml, then:
npx tsx src/index.ts
```

## Advanced: Environment variables only

```bash
export PROXY_PORT=4000
export PROXY_HOST=127.0.0.1
export OPENCODE_GO_KEYS="home:sk-abc123...,work:sk-def456..."
export CIRCUIT_BREAKER_THRESHOLD=5
export CIRCUIT_BREAKER_COOLDOWN_MS=120000
export REQUEST_TIMEOUT_MS=45000
export LOG_LEVEL=debug

npx tsx src/index.ts
```

## Custom config path

```bash
npx tsx src/index.ts --config /etc/saros/config.yaml
```

## Run as background daemon (all platforms)

The proxy ships with a built-in daemon. Once installed globally (`npm install -g saros-proxy` or `pnpm add -g saros-proxy`):

```bash
# Show the overview (running state, harnesses, API keys, config path)
saros-proxy

# Start the daemon (background)
saros-proxy start --port 3000

# Check status
saros-proxy status

# Stop it
saros-proxy stop

# Enable and configure harnesses: writes the provider stub + bundled models
# (omp|ohmypi, pi, oc|opencode, dsh)
saros-proxy configharness omp pi oc dsh

# Remove a harness, or disable sync entirely (no config is rewritten)
saros-proxy configharness --remove pi
saros-proxy configharness --clear

# List the current harness selection
saros-proxy configharness

# Prove every enabled harness answers through the proxy end to end
# (--models = config inspection only, zero requests; --list = likely models,
#  no run; --model <id>/positional pins the model the headless run uses)
saros-proxy probe [--list] [--models] [--model <id>] [model-id]

# Probe model capabilities (liveness, reasoning, tool calling)
saros-proxy probe-models [model-id]

# Show per-key quota usage, token totals and most-used models
saros-proxy usage

# Install autostart (Linux: systemd --user; Windows: VBS script or Registry)
saros-proxy autostart install [--port <port>] [--method systemd|vbs|registry|auto]

# Uninstall autostart
saros-proxy autostart uninstall [--method systemd|vbs|registry|auto]

# Check autostart status
saros-proxy autostart status [--method systemd|vbs|registry|auto]

# Update a global install: stop, reinstall with the manager that installed it, start again, verify
saros-proxy update
saros-proxy update --check          # only compare installed vs npm latest (exit 1 when outdated)
saros-proxy update --yes --force    # no prompt; --force allows a non-global checkout
saros-proxy update --port 3100      # restart the daemon that serves 3100, not the default port
```

`update` reinstalls with the manager that installed the package: it probes
`npm root -g`, `pnpm root -g` and `yarn global dir` and compares the canonical
path against the running package, so a pnpm (`pnpm add -g`) or yarn 1
(`yarn global add`) install updates with its own manager instead of being
refused as "not a global npm package". A checkout, an `npm link` or a
`pnpm link` into one is still refused unless `--force` is passed.

On a pnpm install the package really lives in a versioned store directory —
`.pnpm/saros-proxy@<version>/…` on pnpm 10, `<pnpm root -g>/<hash>/node_modules/
saros-proxy` on pnpm 12, where the hash-named project is replaced on every
install. Both leave a versionless path that the entries use instead: the
`node_modules/saros-proxy` link on pnpm 10, and on pnpm 12 the `<root>/<alias>`
symlink that pnpm's own bin shim launches through. `update` repairs the unit's
`ExecStart` to that path after any successful install (and on the
already-current and `--force` paths), because a version pinned in the unit would
otherwise restart the old code after an update.

On Linux the default is a `systemd --user` unit at
`~/.config/systemd/user/saros-proxy.service` (honouring `$XDG_CONFIG_HOME`), enabled
with `systemctl --user enable` and restarted with `systemctl --user restart`. On
Windows the default is AV-aware (`auto`): Registry when third-party antivirus is
detected, otherwise the Startup-folder VBS.

Manage the unit with systemd, not with the CLI: `saros-proxy stop` exits non-zero
while the service still answers `/health`, because the CLI does not own the unit's
process. `saros-proxy update` is the one exception, and on purpose: when the unit is
active it stops and starts the proxy through `systemctl --user` instead of the PID
file, so an update does not fight the unit's restart policy.

```bash
systemctl --user start|stop|restart|status saros-proxy.service
journalctl --user -u saros-proxy -f
```

The unit runs `serve` in the foreground: without a TTY it cannot prompt for a
passphrase, and the user manager does not inherit the environment of the shell
that ran `install`. If `config.yaml` holds `enc:v1:` envelopes, give the unit a
source through a drop-in (`systemctl --user edit saros-proxy.service`):

```ini
[Service]
Environment=SAROS_PASSPHRASE=your-passphrase
```

`EnvironmentFile=-%h/.config/saros/env` (mode 0600) keeps the value out of the
unit file. A credential is stronger, but `Environment=` can only carry the
credential *path* (`%d/<name>`), never its content — see the
[systemd-creds recipe](configuration.md#api-key-encryption), which wraps `serve` in
`sh -c 'SAROS_PASSPHRASE="$(cat "$CREDENTIALS_DIRECTORY/<name>")" exec …'`.
`systemd-creds` only gained a `--user` mode in v256.

The `start` command automatically syncs model definitions to all enabled harnesses (see [Multi-Harness Integration](harnesses.md#multi-harness-integration-pi-oh-my-pi--dsh)).

## Model Sync Commands

Saros keeps your harness configs in sync with the provider APIs. Which harnesses are synced is opt-in via the harness selection (see [Multi-Harness Integration](harnesses.md#multi-harness-integration-pi-oh-my-pi--dsh)).

```bash
# List which harnesses are enabled for model sync
saros-proxy configharness

# Add oh-my-pi, pi, OpenCode, and dsh: enables + configures each one
saros-proxy configharness omp pi oc dsh

# Remove a harness, or disable sync entirely (no config is rewritten)
saros-proxy configharness --remove pi
saros-proxy configharness --clear

# Sync the live model list from upstream into all enabled harnesses
saros-proxy sync-models

# Prove every enabled harness answers through the proxy end to end
saros-proxy probe [--list] [--models] [--model <id>] [model-id]

# Probe model capabilities (liveness, reasoning, tool calling)
saros-proxy probe-models [model-id]

# Show per-key quota usage, token totals and most-used models
saros-proxy usage
```
`sync-models` fetches the live model list from upstream and writes it to each enabled harness, with metadata from models.dev. When the models.dev metadata cannot be fetched, it logs a `models.metadata-unavailable` warning and continues with the bundled catalog; when a provider catalog cannot be fetched, it logs the same warning and skips that provider's entries. Names whose serving-key count is unknown are written without the `(n)` suffix.
It only touches `providers["saros-proxy"].models` in the target configs. `configharness <h>` creates the config file, its directories and the `saros-proxy` provider when they are missing; `sync-models` can also create them for pi/omp/dsh, while OpenCode needs an existing config. Neither command writes only `models` into a provider that exists but has no endpoint: exit 1 names the harness and config path.
`saros-proxy start` runs the same sync on boot and logs one line per harness (`omp synced to …`, `omp: <error>`), so a daemon started that way only needs `configharness`.
The autostart unit is the exception: it runs `saros-proxy serve` (Linux) or a hidden `start` (Windows), so it does not run the harness sync at boot — after changing the selection there, run `saros-proxy sync-models` (or `saros-proxy restart`) once.
The old name `sync-upstream` still works as a deprecated alias.
`probe` proves every enabled harness (the `configharness` selection) end to end through the running proxy once you pin a model with `--model <id>` (or a positional id): each harness's config must exist, parse, and point at the proxy port; a real headless run must get an answer with that model; and every model it lists must be served by `/v1/models` — except ids with an `@provider` suffix, which route in chat but are never listed. Without a model, `probe` runs nothing: it lists, per harness, the harness-config models that `/v1/models` also serves plus `@provider`-suffixed ids (routed in chat, never listed by `/v1/models`), and exits 1 so you pick one; `--list` prints the same list and exits 0. `--port` always overrides the port in `config.yaml`. Exit 1 names every failing harness; `--models` runs the config inspection only (zero requests). The capability probe moved to `probe-models` (liveness, reasoning, tool-calling per model, 7-day cache).

**Daemon config path:** By default the daemon looks for `config.yaml` at:
- Linux/macOS: `~/.config/saros/config.yaml`
- Windows: `%LOCALAPPDATA%\saros\config.yaml`

Override with `--config`:
```bash
saros-proxy start --port 3000 --config /path/to/config.yaml
```

The PID file, `daemon.log` and captures live in the same directory as `config.yaml` — `~/.config/saros/` on Linux/macOS, `%LOCALAPPDATA%\saros\` on Windows. An installation started before 0.11.0 keeps its pid under `~/.config/saros`; set `SAROS_ALLOW_LEGACY_PID=1` once to stop it, or the new layout takes over on the next start. Without the flag the pre-0.11 PID file is inert — it is never read, migrated or deleted (only `stat`ed, so `stop`/`status` can name it and point at `SAROS_ALLOW_LEGACY_PID=1`) — because that path lives in the operator's real home and an isolated run (a test with a temp config dir, a throwaway container shell) must not signal a live daemon. With the flag set, a live legacy PID is read and migrated into the new directory on first use. `saros-proxy stop` removes the PID file only once the process is confirmed gone: when the kill fails it keeps the handle and exits non-zero, so the next `stop` still finds the daemon (instead of printing "no running proxy daemon" and exiting 0) and `restart` never announces a stop it could not confirm nor start over a busy port. A failed stop also names the exact file it acted on, and removing it never touches the other layout's handle. When the state dir holds no PID but a pre-0.11 one exists, `stop` says where it is and exits non-zero if something still answers `/health` on the configured port — an upgraded install cannot be reported as stopped while it still serves. The child process runs with `NODE_ENV=production` (JSON/NDJSON logging), and **both** its stdout (pino) and stderr are appended to `daemon.log` — the same descriptor for both, with no pipe whose read end the exiting launcher could take away. The file rotates at start: past 10 MB it becomes `daemon.log.1` and up to five are kept. Every boot writes an `evt:"boot"` line — version, node, config path, port, key labels/providers, bundled model count — so an empty log now means the daemon never started, not that logging is silent. When a fresh child dies during startup, `saros-proxy start` reads the lines this boot appended to that same log and reports the reason (`EADDRINUSE`, missing API keys, or the last six lines) before exiting non-zero.

`saros-proxy status` checks the PID file first, then falls back to an os-agnostic `GET /health` port probe — so it reports the truth even when the proxy was started outside the daemon (manually, via autostart, or in another session) and no PID file exists. It also prints the enabled harnesses (`configharness` selection) and, from the daemon's `/health` payload, one line per key with its state (`Keys: 1/2 enabled`, then `work [commandcode] — disabled: auth (401), retry in 42s`). `saros-proxy start` refuses to start a second instance when the configured port is already serving. `saros-proxy stop` exits non-zero whenever something still answers `/health` on the configured port, even when it has no PID file to remove — the process was started outside the daemon or lost its handle.

Every request writes exactly one `evt:"request.complete"` line (requestId, path, model, provider, keyLabel, status, durationMs, stream, attempt), with key selection at `debug` and upstream failures at `warn`. The full event and redaction contract is in [docs/logging.md](logging.md).

Bare `saros-proxy` (no subcommand) prints the same overview without starting anything: running state, harnesses, masked API keys, and config path. To run the proxy in the foreground (e.g. for development or in a container), use `saros-proxy serve [--port <port>] [--config <path>]` — the daemon child and the Docker entrypoint run `serve` under the hood.

---
