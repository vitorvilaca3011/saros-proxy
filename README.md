# Saros

[![CI](https://github.com/vitorvilaca3011/saros-proxy/actions/workflows/ci.yml/badge.svg)](https://github.com/vitorvilaca3011/saros-proxy/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/saros-proxy.svg)](https://www.npmjs.com/package/saros-proxy)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Node.js Version](https://img.shields.io/badge/node-%3E%3D%2022.0.0-brightgreen.svg)](https://nodejs.org/)
[![XERJ Corpus Hub contributor](https://hub.xerj.org/contributors/vitorvilaca3011/badge.svg)](https://hub.xerj.org/contributors/vitorvilaca3011)

Saros — like the eclipse cycle, this proxy predicts exhaustion and rotates accounts before they run out. Built for the OpenCode-Go API, now multi-provider.

Manage multiple API keys behind a single endpoint — OpenCode-Go **and** CommandCode keys can live in the same pool. When one key gets rate-limited, revoked, or returns server errors, the proxy automatically fails over to the next healthy key — zero downtime.

---

## Features

- **Multi-provider keys** — Mix OpenCode-Go (`oc_sk_…` / legacy `sk-…`) and CommandCode (`user_…` / `sk-…`) keys in one pool.
- **Paste-a-key setup** — Drop any text containing keys into the setup wizard; Saros extracts them and identifies the provider by pinging each provider's API (smoke test).
- **Multi-key rotation** — Round-robin across all your API keys.
- **Auto failover** — Retry failed requests with the next healthy key.
- **Circuit breaker** — Disable flaky keys after a configurable threshold, then lazily re-enable them after cooldown.
- **Streaming support** — SSE passthrough with mid-stream error detection.
- **Request timeout** — Configurable timeout with a clean 504 response.
- **Graceful shutdown** — Drains active requests before exiting (no dropped connections).
- **Security hardening** — API key masking in logs, SSRF prevention (HTTPS-only upstream), configurable CORS, host binding validation.
- **Config validation** — CLI args, YAML file, or environment variables with sensible defaults.
- **Health endpoint** — `GET /health` shows key status per key (enabled, why it is out of rotation, when it retries), active requests, circuit-breaker state, and the running package version.
- **Request forensics** — `X-Proxy-Provider` / `X-Proxy-Key-Label` / `X-Proxy-Request-Id` headers on served responses, plus `GET /debug/recent` (last 200 requests in memory, no credentials).
- **No database** — Stateless proxy, zero external dependencies beyond Node.js.


## Installation

### Prompt Install(for the lazy ones)

Don't feel like reading through everything? Copy this prompt and paste it to your AI assistant. It'll read [`docs/LLM_INSTRUCTIONS.md`](https://github.com/vitorvilaca3011/saros-proxy/blob/HEAD/docs/LLM_INSTRUCTIONS.md) and guide you through setup — no keys shared in chat.

```
Install Saros Proxy for my opencode. (https://github.com/vitorvilaca3011/saros-proxy)
Follow the instructions on docs/LLM_INSTRUCTIONS.md.
```

---

### Quick Install

```bash
npm install -g saros-proxy     # npm
pnpm add -g saros-proxy        # pnpm
```

### From Source

```bash
git clone https://github.com/vitorvilaca3011/saros-proxy.git
cd proxy
npm install
npm run build
```

With pnpm the same tree builds after `pnpm install`. pnpm keeps one copy of each
dependency in a machine-wide store and links it into the project, instead of a
full copy per project. pnpm 10 blocks dependency build scripts unless the package
says otherwise, so this repo declares `pnpm.onlyBuiltDependencies` in
`package.json` (`esbuild`, plus `fsevents` on macOS): a clean `pnpm install` runs
those scripts and prints no `Ignored build scripts` warning. Without that field
pnpm warns and points at `pnpm approve-builds`.

> **Requirements:** Node.js >= 22.0.0

---

### Docker

Run in a clean Linux container without installing Node.js locally.

#### Prerequisites

- [Docker](https://docs.docker.com/get-docker/) (Compose v2)

#### Quick start

```bash
# 1. Create config.yaml from the example (edit with your keys)
cp config.example.yaml config.yaml

# 2. Build the image
npm run docker:build

# 3. Start the proxy
npm run docker:run
```

The proxy is now at `http://127.0.0.1:3000`. The Compose service passes
`--host 0.0.0.0` to the container so the published port is reachable;
`config.yaml` stays on `127.0.0.1` for running the proxy directly on the host.

#### Run tests in Docker

```bash
npm run docker:test
```

#### Manual Docker commands

```bash
# Build
docker compose build proxy

# Run in foreground
docker compose up proxy

# Run in background (detached)
docker compose up -d proxy

# View logs
docker compose logs -f proxy

# Stop
docker compose down

# Run tests
docker compose run --rm test
```

#### Configuration with Docker

The Compose service mounts `./config.yaml`, and a YAML file wins over
environment variables for every field it sets. Precedence is
CLI args > `config.yaml` > environment > defaults (`loadConfig` in
`src/config.ts`), so `OPENCODE_GO_KEYS` only takes effect when the mounted file
has no `keys` (or an empty list):

```bash
# Mounted config without keys (or with keys: []): the env var supplies them.
# --service-ports publishes the service's 127.0.0.1:3000:3000 mapping.
docker compose run --rm --service-ports -e OPENCODE_GO_KEYS="home:sk-xxx,work:sk-yyy" proxy

# No mount at all: run the image directly. PROXY_HOST is required because the
# default bind is loopback-only.
docker build -t saros-proxy .
docker run --rm -p 127.0.0.1:3000:3000 \
  -e OPENCODE_GO_KEYS="home:sk-xxx,work:sk-yyy" \
  -e PROXY_HOST=0.0.0.0 \
  saros-proxy
```

With a mounted `config.yaml`, edit that file instead: the env vars above are
ignored for fields it defines.

---

### Setup Wizard

The easiest way to get going:

```bash
# If installed globally
saros-proxy setup

# Or with npx
npx saros-proxy setup
```

The wizard will:
1. Ask for your proxy port (default: 3000)
2. Offer a **paste-a-key mode**: drop any text containing your keys (a `.env` dump, chat message, notes file) — Saros extracts every key and identifies its provider with a live smoke test, showing the detected provider and plan
3. Ask for your API keys manually if you prefer (typed input also auto-detects `user_` CommandCode tokens)
4. Generate `config.yaml` automatically
5. Run a smoke test to verify everything works
6. Configure opencode.json with provider settings and model definitions

Want to run manually instead? Skip the wizard and just create a `config.yaml`:

```yaml
port: 3000
host: 127.0.0.1
upstreamBaseUrl: https://opencode.ai   # default upstream for opencode-go (sk-) keys
keys:
  - label: primary
    key: sk-your-primary-key-here-12345678        # opencode-go
  - label: secondary
    key: sk-your-secondary-key-here-87654321      # opencode-go
  - label: commandcode
    key: user_your-commandcode-token-here         # commandcode (user_ token)
circuitBreakerThreshold: 3
circuitBreakerCooldownMs: 60000
requestTimeoutMs: 30000
```

Then run:

```bash
# Development (hot reload)
npx tsx src/index.ts

# Production (built)
node dist/index.js
```

Test that it's alive:

```bash
curl http://127.0.0.1:3000/health

# Why is a key out of rotation? The `keys` block says it (never the key itself):
#   "keys": [{"label":"work","provider":"commandcode","enabled":false,
#             "reason":"auth","lastError":{"status":401},
#             "retryAfterMs":43876}]

# Query models
curl http://127.0.0.1:3000/zen/go/v1/models

# Chat completion
curl http://127.0.0.1:3000/zen/go/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-4","messages":[{"role":"user","content":"Hello"}]}'
```

---

## Quick start

```bash
# 1. install and add keys (prompt hidden, never on the command line)
npm install -g saros-proxy
saros-proxy setup

# 2. run it
saros-proxy start            # background daemon; `saros-proxy serve` stays in the foreground
curl -s http://127.0.0.1:3000/health | jq '.status, (.keys | length)'

# 3. point a client at it - any OpenAI-compatible tool works
curl http://127.0.0.1:3000/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"glm-5","messages":[{"role":"user","content":"ping"}]}'
```

Adding or rotating a key later is `saros-proxy keys add`, `keys replace`, `keys disable` or `keys rm`.
They rewrite the config in place and the CLI tells you to run `saros-proxy restart` — nothing
hot-reloads the pool, so the daemon keeps the keys it booted with until it is restarted.

---

## Documentation

| Document | What is in it |
|---|---|
| [Architecture][architecture] | Request lifecycle, usage-weighted rotation, circuit breaker, streaming, concurrency, and what is deliberately not enforced. |
| [Configuration][configuration] | Every option, the key format, at-rest encryption, CLI flags. |
| [Usage][usage] | Request shapes, daemon control, model sync, provider pins. |
| [Harnesses][harnesses] | OpenCode, pi, oh-my-pi and dsh: paths, what `configharness` writes. |
| [Providers][providers] | OpenCode-Go versus CommandCode: prefixes, quotas, headers, where they differ. |
| [Difficulties][difficulties] | Symptom to cause to fix: the traps that cost real debugging time. |
| [Troubleshooting][troubleshooting] | What to check, in order, when something fails. |
| [Security][security] | Threat model for keys at rest, reporting a vulnerability. |
| [Development][development] | Tests, gates, project layout, branch model. |
| [LLM instructions][llm] | The prompt-install path, written for an assistant to follow. |

---

---

## License

[MIT](LICENSE) © 2026 Saros Contributors

[llm]: https://github.com/vitorvilaca3011/saros-proxy/blob/HEAD/docs/LLM_INSTRUCTIONS.md
[architecture]: https://github.com/vitorvilaca3011/saros-proxy/blob/HEAD/docs/architecture.md
[configuration]: https://github.com/vitorvilaca3011/saros-proxy/blob/HEAD/docs/configuration.md
[usage]: https://github.com/vitorvilaca3011/saros-proxy/blob/HEAD/docs/usage.md
[harnesses]: https://github.com/vitorvilaca3011/saros-proxy/blob/HEAD/docs/harnesses.md
[providers]: https://github.com/vitorvilaca3011/saros-proxy/blob/HEAD/docs/providers.md
[difficulties]: https://github.com/vitorvilaca3011/saros-proxy/blob/HEAD/docs/difficulties.md
[troubleshooting]: https://github.com/vitorvilaca3011/saros-proxy/blob/HEAD/docs/troubleshooting.md
[security]: https://github.com/vitorvilaca3011/saros-proxy/blob/HEAD/docs/security.md
[development]: https://github.com/vitorvilaca3011/saros-proxy/blob/HEAD/docs/development.md
