# AGENTS.md — Project Instructions for AI Agents

## Project Overview

**saros-proxy** (Saros) — predictive multi-account proxy for the OpenCode-Go and
CommandCode APIs. It keeps a pool of API keys, rotates them by remaining quota,
fails over before a key exhausts, and writes the client configuration of the
coding harnesses that use it (OpenCode, oh-my-pi, pi, dsh).

- **Language:** TypeScript (ESM, `"type": "module"`)
- **Runtime:** Node.js >= 22.12 (`engines` in `package.json`; Hono 5 is ESM-only)
- **HTTP:** Hono + `@hono/node-server`; **CLI:** `@clack/prompts`; **logging:** Pino; **rate limit:** internal `createRateLimiter` middleware (`src/rate-limit.ts`)
- **Test:** Vitest 5.x with `@vitest/coverage-v8` (95% thresholds)
- **Build:** `tsc` → `dist/` (no bundler)
- **Binaries:** `saros-proxy` (`dist/index.js`) and `saros-proxy-setup` (`dist/cli/setup.js`)
- **State:** `config.yaml`, `token-usage.json`, `model-stats.json`, `probe-cache.json`, `harnesses.json` (which harnesses to sync) and `models.json` (the catalog snapshot used by `configharness`) live in the OS config dir (`~/.config/saros` on Linux, `%LOCALAPPDATA%\saros` on Windows). There is no database.

## Commands

| Task | Command |
|---|---|
| Dev server | `npm run dev` |
| Build | `npm run build` |
| Type check | `npm run lint` (`tsc --noEmit` for `src/`, then `tsc --noEmit -p tsconfig.scripts.json` for `src/` + `scripts/`) |
| Run tests | `npx vitest run` |
| Coverage | `npm run coverage` (gate: 95% lines, branches, functions and statements) |
| Setup wizard | `npm run setup` |
| Refresh model catalog | `npm run models:refresh [-- --dry-run\|--check\|--allow-shrink]` |
| Docker image | `npm run docker:build` / `docker:run` |
| Docker suites | `RUN_DOCKER_SMOKE=1 npm run test:docker` (vitest file) / `docker:test` (compose service) |
| E2E (each builds first) | `npm run test:e2e`, `test:lifecycle`, `test:install`, `test:model-e2e`, `test:live-model` |
| Packaged npm tarball | `RUN_NPM_SMOKE=1 npm run test:npm` |
| Source install | `RUN_SOURCE_SMOKE=1 npm run test:source` |

`npm run lint` type-checks `scripts/` as well: a helper script that stops
compiling fails the gate even though no test imports it.

The live suites are gated by environment on purpose and exit 0 with every test
skipped when the gate is missing: `RUN_NPM_SMOKE=1` (npm registry),
`RUN_SOURCE_SMOKE=1` (a real `npm ci`), `RUN_DOCKER_SMOKE=1` (Docker daemon) and
`SAROS_LIVE_E2E=1` + `SAROS_LIVE_API_KEY` (a live model call). A green run without
the gate proves nothing.

## Running Tests

`npx vitest run` works from any invocation (terminal, VS Code, bash tool) — see
"Vitest Hanging on Windows" below for the pool choice that makes this possible.

- `npx vitest run` — default suite: 65 files, 1918 passed + 10 skipped in ~10-11 s (measured 2026/12/11)
- `npx vitest run test/proxy-logic.test.ts` — single file
- `npx vitest run -t "pattern"` — filter by test name
- `tsc --noEmit` (`npm run lint`) works fine from the bash tool for type checking
- `vitest.config.ts` excludes `dist/` (no double run of the compiled tree) and the four process-spawning suites — `install.e2e`, `model-e2e`, `live-model.e2e`, `lifecycle.e2e` — which run through their `npm run test:*` scripts because they need a build and real child processes.
- Coverage excludes `src/index.ts`, `src/cli/setup.ts` and `src/cli/daemon.ts`: process-lifecycle and TTY paths whose mocks would test the mocks, not the code.

### Test Structure

- `test/setup-env.ts` — points the Saros config dir at a per-file temp dir before any `src/*` module is evaluated.
- `test/env-isolation.ts` — shared save/restore of env vars for suites that mutate them.
- `test/global-teardown.ts` — Windows only: forces `process.exit(process.exitCode ?? 0)` 5 s after the run; on POSIX vitest exits on its own.
- `test/fixtures/tls/` — self-signed certificate for the HTTPS upstream tests.
- Suites are named after the module they cover (`config.test.ts`, `token-usage.test.ts`, `model-stats.test.ts`, `secrets-*.test.ts`, `harness-*.test.ts`, ...). The cross-cutting ones are `proxy-logic.test.ts` (selection + circuit breaker), `proxy.test.ts` and `api-endpoints.test.ts` (HTTP surface), `routing.test.ts` / `affinity-routing.test.ts` / `endpoint-affinity.test.ts` (provider routing), `cli-commands.test.ts` (CLI dispatch) and `llm-instructions.test.ts` (the documentation contract — see the docs map below).

## Architecture

```
src/
  index.ts            — Entry point: CLI dispatch, server startup, graceful shutdown
  proxy.ts            — Hono app: routes, CORS, rate limit, forwarding, SSE, failover
  rate-limit.ts       — Fixed-window in-memory rate limiter (per-IP, draft-6 headers, 429 + Retry-After)
  proxy-logic.ts      — Pure logic: key selection, circuit breaker
  config.ts           — YAML/env/CLI config loading, validation, OS config dirs
  constants.ts        — Shared defaults and magic numbers
  logger.ts           — Pino setup + key masking; log-redact.ts scrubs credential shapes
  debug-buffer.ts     — Ring buffer behind GET /debug/recent
  usage-client.ts     — Quota polling per provider (windows, entitlement 403s)
  token-usage.ts      — Per-key token counters (debounced atomic writes)
  model-stats.ts      — Per-model request counters (same write strategy)
  models-catalog.ts   — Loads the bundled assets/models.json
  models-dev.ts       — models.dev canonical metadata reader
  models-fetcher.ts   — Upstream /models fetch + cache
  models-refresh.ts   — Deterministic generator behind npm run models:refresh
  models-sync.ts      — Adds missing upstream models to opencode.json
  model-ladder.ts     — Conservative reasoning-effort ladder
  model-probe.ts      — Capability probe runner; probe-cache.ts caches the results
  key-encryption.ts   — AES-256-GCM + scrypt for `enc:scrypt:` keys
  validation.ts       — Shared validators (port, HTTPS URL, key shape)
  version.ts          — One cached read of the installed version
  providers/
    types.ts          — KeyProvider abstraction (prefixes, chatBasePath, usage, sessionHeader)
    opencode-go.ts    — OpenCode-Go adapter (opencode.ai)
    commandcode.ts    — CommandCode adapter (api.commandcode.ai)
    infer.ts          — Synchronous key-prefix -> provider inference
    index.ts          — Registry, extractKeys(), identifyKey()
  secrets/
    source.ts         — Where the passphrase comes from (SAROS_PASSPHRASE, OS store)
    envelope.ts       — `enc:v1:` envelope for secrets at rest
    boot.ts           — Boot-time resolution and the structured boot log line
  cli/
    setup.ts          — Interactive setup wizard (testProxy exported for tests)
    help.ts           — Help text; llm-instructions.test.ts checks it against the prompt
    overview.ts       — Output of the bare `saros-proxy` command
    daemon.ts         — start/stop/restart/status background daemon
    autostart.ts      — systemd --user unit / Windows logon entry
    update.ts         — `saros-proxy update` for npm, pnpm and yarn installs
    update-check.ts   — Registry version check
    keys.ts           — `keys add|replace|enable|disable|rm|encrypt`
    key-state.ts      — Per-key state block shared by the CLI outputs
    secret.ts         — `secret set|status`
    usage.ts          — `usage` report
    port-owner.ts     — Who listens on a port (daemon conflict diagnosis)
    log-render.ts     — One pino record -> one human CLI line
    harness-sync.ts   — Harness selection setting + sync orchestrator
    harness-state.ts  — Read-only state of each harness config file
    harness-models.ts — Shared model-shape helpers for omp/pi
    harness-probe.ts  — End-to-end proof per enabled harness (`probe`)
    config-shape.ts   — Small guards shared by the harness config writers
    opencode-config.ts / omp-config.ts / pi-config.ts / dsh-config.ts — one writer per harness
    ui.ts             — @clack/prompts wrapper
```

HTTP surface: `GET /health`, `GET /debug/recent`, `GET /v1/models`,
`GET /zen/go/v1/models`, plus the wildcard proxies `/zen/go/v1/*` and `/v1/*`
(the latter is remapped onto the selected provider's `chatBasePath`).

### Key Design Decisions

- **Config:** YAML in the OS config dir, validated at startup. Backup created on re-setup. Keys may be plaintext or sealed in the `enc:v1:` envelope; the passphrase comes from `SAROS_PASSPHRASE`, the OS secret store (`saros-proxy secret set`) or a TTY prompt, never from the YAML. Legacy `enc:scrypt:` values still open with `OPENCODE_GO_ENCRYPTION_KEY`.
- **Rotation:** Usage-weighted by the tightest quota window (5-hour 20%, weekly 50%, monthly 100% of the monthly allowance); `docs/architecture.md` carries the formula and the CommandCode cap inference.
- **Failover:** Retries the next healthy key with automatic fallback on errors.
- **Circuit breaker:** Per-key cooldown on 401/429/5xx. Lazy re-enable on next request.
- **Streaming:** Detects `text/event-stream` responses and pipes chunks with failover.
- **Token accounting:** Each forwarded response's `usage` (final SSE chunk for streams, top-level object otherwise) is booked per key label in `src/token-usage.ts` and persisted to `<config dir>/token-usage.json` with debounced atomic writes (mirrors `model-stats.ts`). Streaming requests get `stream_options.include_usage` injected when the provider advertises `supportsStreamUsage` and the client didn't set the option itself. Upstreams split or repeat the counts across chunks (Anthropic sends prompt tokens on `message_start`, CommandCode repeats `usage`), so the fields are merged per field by the largest value and the stream is booked once at the end.
- **Session headers:** `KeyProvider.sessionHeader` (OpenCode-Go: `x-opencode-session`, required live — 400 `MissingSessionID` otherwise) is forwarded when the client sends it and derived from the conversation (model + first user turn, system prompt excluded) when it doesn't. Body prep for one attempt happens in a single JSON pass (`prepareOutboundRequest` in `proxy.ts`).
- **Entitlement gating:** the usage refresh also classifies 403s that mean "account has no plan for this provider" (`src/usage-client.ts:isEntitlementError` — opencode-go `EntitlementError`, commandcode `upgrade_required`). Such keys get `entitled = false` in `ProxyState` (`setKeyEntitlement`) and are skipped by selection without touching the circuit breaker; a later refresh that returns usage flips them back. `/health` exposes `entitledCount`.
- **Key identification:** `oc_sk_…` is minted only by OpenCode-Go → definitive `yes` without a network probe; `user_…` → CommandCode; legacy `sk-…` is shared between providers, so it stays ambiguous and identification falls back to the live read-only smoke test. Validation, paste extraction and `inferProvider` accept all three prefixes.
- **Harness config:** `configharness` writes one file per harness — `opencode.jsonc`, omp `models.yml`, pi `models.json`, dsh `cordis.patch.yml` — and `sync-models` runs the full sync across every enabled harness: pi/omp/dsh get their model list rewritten from the catalog, while the opencode upstream diff only adds ids missing from `opencode.json`. `probe` proves each enabled harness end to end.
- **Model catalog:** `assets/models.json` is generated. Do not hand-edit it: `npm run models:refresh` merges models.dev metadata with the live catalogs, and the Models refresh workflow regenerates it weekly with a data-only PR into `dev`.
- **Security:** CORS origin whitelist, HTTPS-only upstream, key filtering (min 20 chars; `oc_sk_`, `sk-` or `user_` prefix).
- **Rate limiting:** Fixed window of 100 req/min per IP by the internal `createRateLimiter` middleware (`src/rate-limit.ts`): window anchored on the client's first request, draft-6 `RateLimit-*` headers, `429` with `{"error":"Too many requests, please try again later"}` and `Retry-After`. Key comes from `x-forwarded-for` (first hop), then `x-real-ip`, then the optional `remote` context variable (`@hono/node-server` does not set it; direct clients fall into `unknown`), then `unknown`. State is per app instance and expires opportunistically, with no background timer.

## Scripts

`scripts/` holds manual, live checks. They are not part of the suite and CI
never runs them; `npm run lint` does type-check them.

| Script | What it does | Run |
|---|---|---|
| `refresh-models.ts` | Regenerates `assets/models.json` from models.dev + the live provider catalogs. `--check` prints the diff and exits 1 on drift, `--dry-run` writes nothing, `--allow-shrink` accepts losing more than half the models. | `npm run models:refresh [-- --check]` |
| `live-proxy-e2e.ts` | Starts the real proxy with a real CommandCode key and sends one chat completion (spends ~1 token). | `CC_KEY=… npx tsx scripts/live-proxy-e2e.ts` |
| `live-alias-check.ts` | Two-key pool (opencode-go + commandcode): checks the `/models` key-count annotation and that an OpenCode-named id routed to the CommandCode key is rewritten to the native id (it also sends one chat completion). | `OC_KEY=… CC_KEY=… npx tsx scripts/live-alias-check.ts` |
| `live-identify-check.ts` | Exercises paste extraction and live key identification; the probes are read-only, no quota spent. | `CC_KEY=… npx tsx scripts/live-identify-check.ts` |

The `live-*` scripts hit real APIs: `live-proxy-e2e` and `live-alias-check`
spend quota, `live-identify-check` only reads. They diagnose a provider, they
never gate a change.

## Documentation Map

`README.md` is the front page; the detail lives under `docs/`. Keep them in
step with the code — several are the only place a rule is written down.

- `docs/architecture.md` — request path, rotation math, streaming, token accounting. Update it when one of those rules changes.
- `docs/configuration.md` — every config key, its default and its env var.
- `docs/providers.md` and `docs/commandcode-research.md` — provider shapes and the measured CommandCode payloads.
- `docs/harnesses.md` — what `configharness` writes for each client.
- `docs/security.md`, `docs/logging.md`, `docs/troubleshooting.md`, `docs/usage.md`, `docs/development.md`, `docs/difficulties.md`.
- `docs/LLM_INSTRUCTIONS.md` — the prompt a user pastes into their own assistant. `test/llm-instructions.test.ts` pins its literals: the JSON question block, the section 2.6 `configharness` table, the config option names and every `saros-proxy <subcommand>` it mentions, checked against `printHelp()`. It does not read the wizard, so a renamed flag only fails once the doc changes: change doc and test together.

## Known Issues & Gotchas

### Windows Child Process Lifecycle

- `child.kill()` on Windows only kills `cmd.exe` (the shell wrapper), not the actual `npx tsx` child process. Orphaned processes keep the event loop alive.
- **Fix:** Use `taskkill /T /F /PID <pid>` to kill the entire process tree.
- `testProxy()` in `src/cli/setup.ts` uses `killProcessTree()` for this reason.

### Vitest Hanging on Windows

- Vitest's default `'forks'` pool hangs on Windows because tinypool fork workers don't shut down cleanly — they hold stdio pipes open, so the bash tool's pipe capture never returns.
- **Fix:** `pool: 'vmThreads'` in `vitest.config.ts` (runs tests in a VM context backed by `worker_threads`, no OS-level process boundary to leak handles).
- **Also kept:** `globalSetup`/`teardown()` that, on Windows only, forces `process.exit(process.exitCode ?? 0)` after 5 s — an unconditional exit raced the v8 coverage serialization and reported partial coverage.
- **Also:** `closeAllConnections()` on HTTP servers before `server.close()` to kill keep-alive sockets.
- `dist/` is excluded from vitest to prevent running tests twice (`.js` + `.ts`).

### testProxy Race Condition

- When polling `/health`, if a non-proxy server returns 200 with non-JSON body, `res.json()` throws.
- **Critical:** `started = true` and `clearTimeout()` must happen AFTER `await res.json()`, not before. Otherwise the timeout is cleared and the promise hangs forever.

### vi.mock() Hoisting

- Vitest hoists `vi.mock()` and `vi.hoisted()` to the top of the file regardless of where they're written.
- **Rule:** Always place them at the top level of the test file, not inside `describe` blocks.

### Temp Directory Cleanup on Windows

- `rmSync(tmpDir, { recursive: true, force: true })` can fail with EPERM if child processes still hold file handles.
- The smoke tests log a warning but don't fail — this is expected on Windows.

## Versioning & Releases

**Bump the npm version only for feature or behavioral changes.** Docs-only changes (README, docs, CHANGELOG, comments) merge to `dev` WITHOUT a version bump and WITHOUT publishing to npm.

- Never republish a taken version; check `git tag --list 'v*'` and the npm registry before choosing one. `package.json` and the newest tag stay in lockstep.
- Pushing a `v*` tag is what publishes: the **Publish** workflow authenticates with OIDC (no `NPM_TOKEN`), attaches provenance, publishes to npmjs.org and mirrors the package to GitHub Packages as `@vitorvilaca3011/saros-proxy`. It refuses a tag that disagrees with `package.json` or whose commit is not on `master`.
- Feature release: bump `package.json` on `dev` through a PR → `npm run lint` + `npx vitest run` → run the **Cut Release** workflow with the new version (it opens `release/X.Y.Z` → `master`) → merge that PR → `git tag v<x.y.z> && git push origin v<x.y.z>`. Never `npm publish` by hand, never push to `master`, never tag a feature branch.
- Docs-only: merge to `dev`. No bump, no tag, no publish.

## Code Conventions

- ESM imports with `.js` extension: `import { foo } from './bar.js'`
- Export functions from `setup.ts` for testability (already done)
- No `any` unless absolutely necessary
- Prefer `const` over `let`
- Error messages should be descriptive for CLI output
- YAML config keys: `port`, `host`, `upstreamBaseUrl`, `upstreams`, `circuitBreakerThreshold`, `circuitBreakerCooldownMs`, `requestTimeoutMs`, `allowedOrigins`, `keys`. Most defaults live in `src/constants.ts`; `circuitBreakerThreshold` defaults to 3 in `config.ts`. The reference is `docs/configuration.md`.

## Working Rules for Agents

These apply to every agent working on this repository, not only to whoever wrote the change.

### Non-negotiable

- **Never delete a file or folder without asking.**
- **Logs are a non-negotiable feature.** New behaviour ships with log lines that explain it — for our debugging and for whoever reads `daemon.log` later.

### Keep the project moving

- Every bug gets a **regression test** that fails before the fix and passes after it.
- An issue found outside the current change: **ask whether it is already known**, then open it with `gh issue create`. Write it for a reader with no access to our plans — symptom, command, log lines, `file:line` — not a narrative of how we got there.
- A script written for a repeated task is offered to the user for reuse instead of being left in a scratch directory.

### Contributor context

- Commits follow **Conventional Commits** (`fix(cli): …`, `docs(models): …`).
- Dates in docs are `YYYY/MM/DD`; PT-BR documents aimed at non-developers use `DD/MM/YYYY`.
- Any task or documentation edit gets its **own branch**.
- **Branch flow is `feat/*` → `dev` → `release/X.Y.Z` → `master`.** `master` is the default
  (published) branch and `dev` the integration/test one. A PR into `master` must come from
  `dev`, `release/*` or a `dependabot/*` head (security updates target the default branch, so
  those open against `master`; bring the same fix into `dev` afterwards); the *Release flow
  guard* workflow enforces it and a ruleset on `master` requires that check, so only a `v*`
  tag on a commit already on `master` publishes. Never branch a feature off `master`.
- No identifier or comment named after a plan or story (`Phase4FinalTests`, `// Feature X (D8)`): a future reader has no plan.
- **ASCII only** in code and comments (no `á`, `é`, `ã`); accented text belongs to documents.

### Presenting measurements

- When a comparison or measurement fits a visual form, use it: diagram, chart, table, timeline, range plot. Two runs side by side belong in a table, not in a comma-separated sentence.
- Prefer Mermaid over ASCII art for diagrams.
- Only where it fits: a single number, a constraint or a decision stays as prose. Never force a visual that hides the point.

### Code quality

- **TDD** when developing; **DRY**, **SOLID** starting with **SRP**; readability first.
- Comment complex logic only, and only about what the code does — never about local task numbering.
- After editing a file or a piece of logic, run that file's unit tests (`npx vitest run test/<file>.test.ts`) and confirm the behaviour is unchanged.
- Prefer async APIs; be careful with race conditions in unit tests.
- Extract a method when a pattern repeats inside a file; extract a helper module when it repeats across files.
- Limits: cognitive complexity ≤ 15 (target < 10), cyclomatic complexity < 10, nesting ≤ 3 levels, functions aiming under 30 lines.
- File order is high level to low level: variables (imports, constructors, module state), then the high-level methods that compose the logic, then the low-level methods with the decisions documented. `#region` blocks are welcome where the language supports them; name each one after the file's own context, never "High level methods".
- Tests never carry real credentials or customer data — no live API key, token, PAN, real name or postal code. Tests do use key-shaped strings, but only obviously fake ones (`sk-test…`, `user_testkey…`, `oc_sk_…` with a synthetic body).
