# Harness Integration

OpenCode, pi, oh-my-pi (omp) and dsh: the config file each one uses, what `configharness` writes and what a sync replaces.

Configure OpenCode to route API requests through the proxy. Edit your OpenCode config file at `~/.config/opencode/opencode.json` (global) or `opencode.json` in your project root:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    "saros-proxy": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "Saros",
      "options": {
        "baseURL": "http://127.0.0.1:3000/zen/go/v1",
        "apiKey": "not-used"
      },
      "models": {
        "glm-5": { "name": "GLM-5" },
        "kimi-k2.5": { "name": "Kimi K2.5" },
        "qwen3.7-plus": { "name": "Qwen 3.7 Plus" }
      }
    }
  }
}
```

**Key points:**
- `baseURL` must end at `/v1` — OpenCode appends route paths internally
- `apiKey` can be anything — the proxy handles real key selection
- Model IDs must match what upstream expects (e.g., `glm-5`, not `opencode-go/glm-5`)
- Restart OpenCode after editing the config

**Alternative: Environment variable substitution**

```jsonc
{
  "provider": {
    "saros-proxy": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "Saros",
      "options": {
        "baseURL": "{env:OPENCODE_PROXY_URL}",
        "apiKey": "{env:OPENCODE_PROXY_KEY}"
      }
    }
  }
}
```

Then set: `export OPENCODE_PROXY_URL=http://127.0.0.1:3000/zen/go/v1`

**Using the proxy in OpenCode:**

Select the proxy provider in OpenCode's model picker, or set it as default:

```jsonc
{
  "provider": { /* ... as above ... */ },
  "model": "saros-proxy/glm-5"
}
```

---

## Multi-Harness Integration (pi, oh-my-pi & dsh)

Besides OpenCode, Saros can keep its provider + model config in sync for the `pi`, `oh-my-pi` (`omp`), and DeepSeek Harness (`dsh`) harnesses. They use different config files:

| Harness | Config file | Format |
|---|---|---|
| OpenCode | `~/.config/opencode/opencode.jsonc` (or `opencode.json`) | JSON/JSONC |
| pi | `~/.pi/agent/models.json` | JSON |
| oh-my-pi (`omp`) | `~/.omp/agent/models.yml` | YAML |
| DeepSeek Harness (`dsh`) | `~/.dsh/profiles/web/cordis.patch.yml` | YAML (patch layer) |

Sync is opt-in per harness, configured with the `configharness` command. The selection is stored in the saros state directory next to `config.yaml` and `daemon.log`: `$XDG_CONFIG_HOME/saros/harnesses.json` on Linux/macOS (default `~/.config/saros/harnesses.json`) and `%LOCALAPPDATA%\saros\harnesses.json` on Windows.

On upgrade, if that file is missing and the pre-fix `~/.config/saros/harnesses.json` exists at a different path, Saros copies it once into the state directory and logs a warning naming both paths (the legacy file is kept). This prevents pi/omp/dsh from silently dropping out of the boot sync on Windows or when `XDG_CONFIG_HOME` points outside `~/.config`.

Commands:

```bash
# Enable + configure omp, pi, OpenCode and dsh (additive)
saros-proxy configharness omp pi oc dsh

# Remove a harness, or disable sync entirely (no config is rewritten)
saros-proxy configharness --remove pi
saros-proxy configharness --clear

# See the current selection
saros-proxy configharness

# Accepted names: omp | ohmypi, pi, oc | opencode, dsh
```

`configharness` is additive: each command adds the named harnesses to the current selection (running `configharness omp` then `configharness pi` enables both). The stored selection starts empty, so `configharness pi` enables only pi. Use `--remove <h>...` to disable specific harnesses or `--clear` to disable sync for every harness.

Behavior:

- If `harnesses.json` does not exist, `sync-models` and the no-flag `configharness` listing still use OpenCode (the legacy default); `configharness <h>` never adds it implicitly.
- An explicit empty selection (`{"harnesses":[]}`) disables sync entirely.
- `configharness <h>` writes the harness config: it creates the file, its directories and the `saros-proxy` provider stub with the bundled model list, then prints `✓ <h> configured at <path>`. It exits 1 naming every harness it could not configure.
- A provider that already exists but is empty is completed (pi/omp: `baseUrl`/`api`/`compat`; OpenCode: `npm` + `options.baseURL`; dsh: `baseUrl`/`api`/`apiKey`). A non-empty provider without an endpoint is rejected instead of receiving a model list it cannot serve.
- Only `providers["saros-proxy"].models` is replaced; all other providers, fields, and settings are preserved, and a `<file>.backup` is created before the first write.

**dsh installs:** `configharness dsh` creates `~/.dsh/profiles/web/cordis.patch.yml` when it does not exist. If the file already exists, only the `llm-pi-ai` row and the `saros-proxy` provider inside it are created when absent; every other row, every other provider, and the leading comment header are preserved. `cordis.yml` is never touched — dsh regenerates it at boot.

The bare `saros-proxy` overview reports the real state of each enabled harness by reading its file: `configured`, `enabled, not configured` (file present, provider missing/incomplete), or `missing config`.

The model list written to each harness comes from the live provider catalogs (opencode-go) enriched with models.dev metadata, merged with any CommandCode-only models — falling back to the bundled `assets/models.json` when offline — so every harness stays current alongside OpenCode.
When the models.dev metadata cannot be fetched, `sync-models` logs a `models.metadata-unavailable` warning that names and rotation counts may be stale and falls back to the bundled `assets/models.json`. When a provider catalog cannot be fetched, it logs the same warning and skips that provider's entries (no bundled fallback for it). A rotation count is only annotated when every serving provider answered definitively; a provider that answered `maybe` (catalog not loaded) leaves the name without `(n)` instead of writing a misleading count.

> **Why a static model list?** The harnesses use a static `models` list on purpose. `pi` has no `/v1/models` discovery for custom providers, and `oh-my-pi`'s discovery cannot recover reasoning/context/output metadata for provider model IDs. `dsh` replaces only `providers["saros-proxy"].models` in its patch layer (`cordis.patch.yml`), which dsh rewrites at every boot — a static, explicitly-managed list is the only reliable source. Dynamic discovery would silently break thinking-level (`:max`/`:high`) role configs.

---

## Proving a harness end to end (`saros-proxy probe`)

`configharness`/`sync-models` write the config; `probe` proves it works. The model is never assumed: running `probe` with `--model <id>` (or a positional id) checks, in order:

1. **Config** — the file exists, parses, and its `saros-proxy` provider points at the proxy's port.
2. **Headless run** — a real non-interactive run answers through the proxy: minimal prompt `Reply with exactly: ok`, 120 s timeout, with the exact model id you passed. A model that is not listed in the harness config fails with `model "<id>" is not listed in the harness config`.
3. **Model cross-check** — every model the harness lists is served by `/v1/models`. Ids with an `@provider` suffix (e.g. `vendor/model@commandcode`) are exempt: the proxy strips the suffix and routes them in chat, but the catalog never lists them.

Without a model, `probe` runs nothing: it lists, per enabled harness, the likely models — the harness-config models that `/v1/models` also serves, plus ids with an `@provider` suffix (they route in chat and never appear in `/v1/models`) — and exits 1 telling you to pick one. `--list` prints the same list and exits 0. In the listing and end-to-end modes a green `✓` only appears after a real headless run; `--models` is the declared exception and prints its `✓` from config inspection alone.

```bash
saros-proxy probe                  # list the likely models per harness and exit 1 (nothing runs)
saros-proxy probe --list           # the same list, exit 0 (nothing runs)
saros-proxy probe --models         # config inspection only (zero requests)
saros-proxy probe glm-5.4          # pin the model used for the headless run (or --model glm-5.4)
saros-proxy probe --help           # usage, without probing
```

Output of a pinned run is one line per harness — `✓ omp · 99 models · 812 ms` or `✗ dsh · binary not found: dsh` — and the exit code is 0 only when every harness passed. The proxy is checked first (`/health`): when it is down, every harness fails with `proxy not reachable` and no binary is executed. An unreadable `/v1/models` downgrades the cross-check to a warning instead of failing the run. A missing harness binary is a named failure (`binary not found: <name>`), never a crash. `--port` always wins over the port in `config.yaml`; `--config` and `--host` are rejected as unknown flags. A corrupt `harnesses.json` or an unknown harness id is an error (exit 1), never "nothing to probe". The headless exec launches the harness binary directly, so on Windows npm-installed `.cmd` shims cannot be …

The headless command per harness (success = exit 0 with non-empty stdout; what the harness prints is not interpreted):

| Harness | Command |
|---|---|
| OpenCode | `opencode run --standalone --format json --model saros-proxy/<model> "Reply with exactly: ok"` |
| pi | `pi -p --mode json --no-session --model saros-proxy/<model> "Reply with exactly: ok"` |
| omp | `omp -p --mode json --no-session --model saros-proxy/<model> "Reply with exactly: ok"` |
| dsh | `dsh --profile headless --json --patch <overlay> "Reply with exactly: ok"` |
dsh's headless profile ships with an empty patch layer, so the probe generates a per-run overlay in the saros state directory that injects the `saros-proxy` provider row (routing fields only — copied from `~/.dsh/profiles/web/cordis.patch.yml` when readable) plus the `agent-default-model` row pinning the probe model, and removes it afterwards. When the web patch is unreadable, `inspect()` already reports the missing provider, so the run fails there before any headless attempt; a model-row-only overlay cannot route on its own. `dsh` must be on `PATH`.

The per-model capability probe (liveness, reasoning, tool calling, 7-day cache) lives in `saros-proxy probe-models`.
