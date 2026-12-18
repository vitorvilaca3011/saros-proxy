# Providers: OpenCode-Go and CommandCode

Saros speaks one dialect to its clients (the OpenCode-Go shapes: `/zen/go/v1/...`, or `/v1/...` as an
alias) and two upstreams behind it. Most days the difference does not matter; the table and the rules
below are the cases where it does.

## The two upstreams

| | OpenCode-Go | CommandCode |
|---|---|---|
| Base URL | `https://opencode.ai` | `https://api.commandcode.ai` |
| Key prefix | `oc_sk_` (definitive) | `user_` (definitive); `sk-…` console keys are shared and need `provider: commandcode` |
| Chat surface Saros forwards to | `/zen/go/v1/...` (canonical) | `/provider/v1/...` (remapped per request) |
| Quota endpoints | `GET /zen/go/v1/usage` | `GET /alpha/billing/credits` (windows), `GET /alpha/billing/subscriptions` (plan) |
| Session header | required: `x-opencode-session` | required: `CommandCode-Session-Id` (client fallback headers accepted) |
| Identity headers | `Authorization` + `User-Agent: cli` (Cloudflare rejects browser UAs) | `Authorization` + the `X-Command-Code-CLI-*` identity set |
| `reasoning_effort` | forwarded as sent | validated against `off\|low\|medium\|high\|xhigh\|max` |
| Model names | provider-native ids | vendor-prefixed ids; `claude-*` only over `/messages` |

A `sk-` credential is the ambiguous case: Saros infers OpenCode-Go unless the entry sets an explicit
`provider:`. That field always wins over prefix inference, and routing does not re-infer the prefix
afterwards.

## How multi-provider routing works

- Clients always speak the canonical OpenCode-Go shapes (`/zen/go/v1/...` or the `/v1/...` alias).
- When a request is served by a CommandCode key, Saros remaps the route to CommandCode's
  OpenAI-compatible surface (`/provider/v1/...`) and injects the provider's identity headers —
  transparent to the client.
- Models uniquely named by a provider are routed to a key of that provider first; other providers
  remain as fallback.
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
  user turn) when the client sends none — a harness that only attaches the header on some request
  paths would otherwise get `400 MissingSessionID`. A probe without it answers `400` before it looks
  at the credential, which reads like a broken key.
- **The user agent is fixed.** Cloudflare in front of `opencode.ai` rejects forwarded browser agents, so
  every request carries `User-Agent: cli`, including the usage probe.

## CommandCode specifics

- **Cloudflare sits in front of the API.** A missing or browser-like `User-Agent` gets
  `403 error code: 1010`; Saros sends the CLI identity instead. The same wall protects the
  `/alpha` routes, which is why a bare `curl` can fail where the proxy succeeds.
- **The session header is mandatory since 2026-12-23 00:00 UTC.** `/provider/v1` routes
  (`/chat/completions`, `/responses`, `/messages`) answer `400 session_id_required` without
  `CommandCode-Session-Id` (1..256 printable ASCII characters, one stable value per conversation).
  Saros forwards a valid value verbatim; when the client sends none under that header it accepts
  CommandCode's documented fallback headers in Saros's preference order (specific before generic:
  `X-Claude-Code-Session-Id`, `x-deepseek-harness-session-id`, `agent-session-id`,
  `x-session-affinity`, `x-session-id`, `session-id`, `session_id`) and copies the first valid one
  into `CommandCode-Session-Id` while leaving the original header intact when it is valid. Invalid or
  empty values are skipped, invalid session headers are dropped from the forwarded request, and
  without a valid header Saros derives a stable id from the conversation (`prompt_cache_key`, first
  user message, or the Responses `input`). On `/v1/responses` with `previous_response_id` and a
  short `input` (for example only `function_call_output`), every turn carries only the new delta, so
  the derived id changes per request: the client must send a session header (or a stable
  `prompt_cache_key`) to keep one id for the whole conversation.
- **`reasoning_effort` is whitelisted.** A value outside `off|low|medium|high|xhigh|max` is a
  `400 invalid_request_error` with `param: reasoning_effort`. Known aliases (`minimal` → `low`, and the
  rest of the alias table) are remapped in place; a value with no alias is **removed** from the body and
  logged with `to: null`, because the same value answers `200` on OpenCode-Go and passing it through
  would fail only on the keys of one provider — a `RequestFault`, which is never retried.
- **Model ids carry the vendor prefix** (`deepseek/deepseek-v4.1-flash`, not `deepseek-v4.1-flash`); a
  bare name answers `400 unsupported_model`, which looks like a broken endpoint.
- **`claude-*` is advertised for `/messages` only.** CommandCode's catalogue lists those entries without
  `/chat/completions`, so a chat request with one answers `unsupported_model` (verified live) while
  `/v1/messages` is forwarded normally. The catalogue's endpoint field, not the id prefix, is what
  decides.


## Shared behaviour: a plan error is not a credential error

A `403 MODEL_NOT_IN_PLAN` means the key is valid and the plan does not include that model. Settle
validity first (the smoke test below) before blaming the key. Both upstreams can answer it, and the
code does not attribute the status to one provider — do not read a provider from the error alone.

## Smoke test (key identification)

`identifyKey` verifies a key by pinging each candidate provider with a cheap, read-only request (no
token spend): OpenCode-Go `GET /zen/go/v1/usage`, CommandCode `GET /alpha/billing/subscriptions` (a
`200` also yields `data.planId`). `200` = valid, `401/403` = rejected, network error = inconclusive.
The setup wizard uses this to label pasted keys; you can run it yourself:

```bash
CC_KEY=user_your-token npx tsx scripts/live-identify-check.ts
```

## Evidence

`commandcode-research.md` in this directory is the dated investigation (what was measured, when, and
what changed). Read it when a claim above needs its evidence; this page is the live contract.
