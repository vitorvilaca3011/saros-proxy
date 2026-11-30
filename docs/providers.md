# Providers: OpenCode-Go and CommandCode

Saros speaks one dialect to its clients (the OpenCode-Go shapes: `/zen/go/v1/...`, or `/v1/...` as an
alias) and two upstreams behind it. Most days the difference does not matter; the table and the rules
below are the cases where it does.

## The two upstreams

| | OpenCode-Go | CommandCode |
|---|---|---|
| Base URL | `https://opencode.ai` | `https://api.commandcode.ai` |
| Key prefix | `oc_sk_` (definitive) | `user_` (definitive); `sk_`/`sk-` console keys are shared and need `provider: commandcode` |
| Chat surface Saros forwards to | `/zen/go/v1/...` (canonical) | `/provider/v1/...` (remapped per request) |
| Quota endpoint | `GET /zen/go/v1/usage` | `GET /alpha/billing/credits` (windows) and `GET /alpha/billing/subscriptions` (plan) |
| Session header | required: `x-opencode-session` | not used |
| `reasoning_effort` | forwarded as sent | validated against `off\|low\|medium\|high\|xhigh\|max` |
| Model names | provider-native ids | vendor-prefixed ids, plus `claude-*` |
| Identity headers | bearer token only | CLI identity headers required (Cloudflare in front) |

An `sk-` credential is the ambiguous case: Saros infers OpenCode-Go unless the entry sets an explicit
`provider:`. That field always wins over prefix inference.

## How multi-provider routing works

- Clients always speak the canonical OpenCode-Go shapes (`/zen/go/v1/...` or the `/v1/...` alias).
- When a request is served by a CommandCode key, Saros remaps the route to CommandCode's
  OpenAI-compatible surface (`/provider/v1/...`) and injects the provider's identity headers —
  transparent to the client.
- Models uniquely named by a provider (e.g. `claude-*` or vendor-prefixed ids on CommandCode) are
  routed to a key of that provider first; other providers remain as fallback.
- Synced harness configs may list provider-specific models as `model@commandcode`; the suffix selects
  the provider and is stripped before forwarding. The pin is authoritative: key selection is
  restricted to that provider, so a pin whose provider cannot serve the model still reaches that
  upstream and surfaces its error instead of a local 503.
- The `/health` endpoint reports per-provider key counts under `providers`, and a `keys` array with
  each key's state: `enabled`, `entitled`, `consecutiveFailures`, `disabledAt`, `retryAfterMs`, and
  `lastError` (`status` + `reason`: `auth`, `quota`, `rate_limit`, `server`). The credential is never
  part of the response.
- When no key can serve a request, the `503` body says which keys are out and why — `keys[]` with
  `reason`/`lastStatus`/`retryAfterMs`, plus a `causes[]` list (revoked key, exhausted quota, rate
  limit, missing plan, or a `@provider` pin with no usable key). The legacy `error` field
  (`All API keys are temporarily unavailable`) is still present.
- Usage-based weighted rotation uses each provider's queryable usage endpoint. Both contribute a
  monthly percentage of their own budget, and rotation weighs the tightest window scaled to that
  budget; token consumption stays tracked per key and shown by `saros-proxy usage` (see
  [Usage-Weighted Rotation](architecture.md#usage-weighted-rotation) and
  [Token Accounting](architecture.md#token-accounting)).
- The credential prefix is not re-inferred at routing time: an entry declared `provider: commandcode`
  is sent to CommandCode and reported as `commandcode` even with an `sk-…` credential.

## OpenCode-Go specifics

- **The session header is mandatory.** `x-opencode-session` is used for routing and prompt caching.
  Saros forwards a client-supplied value untouched and derives one from the conversation (model + first
  user turn) when the client sends none — a harness that only attaches the header on some request paths
  would otherwise get `400 MissingSessionID`.
- A probe without the header answers `400 MissingSessionID`, which reads like a broken key. Always send
  it when testing a credential by hand.

## CommandCode specifics

- **Cloudflare sits in front of the API.** A missing or browser-like `User-Agent` gets
  `403 error code: 1010`; the provider sends a CLI identity. The same wall protects the `/alpha` quota
  routes, which is why a bare `curl` can fail where the proxy succeeds.
- **`reasoning_effort` is whitelisted.** A value outside `off|low|medium|high|xhigh|max` is a
  `400 invalid_request_error` with `param: reasoning_effort`, classified as a `RequestFault` — no retry
  and no failover, because the same body answers `200` on OpenCode-Go. Map unknown levels to the
  nearest accepted one and log both values instead of deleting the field.
- **Model ids carry the vendor prefix** (`deepseek/deepseek-v4.1-flash`, not `deepseek-v4.1-flash`); a
  bare name answers `400 unsupported_model`, which looks like a broken endpoint.
- **`/messages` serves only `claude-*`.** `MODEL_NOT_IN_PLAN` (403) there is a plan fact, not a
  credential fact: settle validity on `/alpha/billing/subscriptions` (`200` + `status: active`) before
  blaming the key.

## Smoke test (key identification)

`identifyKey` verifies a key by pinging each candidate provider with a cheap, read-only request (no
token spend): OpenCode-Go `GET /zen/go/v1/usage`, CommandCode `GET /alpha/billing/subscriptions` (which
also reports the subscription plan). `200` = valid, `401/403` = rejected, network error = inconclusive.
The setup wizard uses this to label pasted keys; you can run it yourself:

```bash
CC_KEY=user_your-token npx tsx scripts/live-identify-check.ts
```

## Evidence

`commandcode-research.md` in this directory is the dated investigation (what was measured, when, and
what changed). Read it when a claim above needs its evidence; this page is the live contract.
