# Architecture

How a request travels through Saros: key selection, usage-weighted rotation, circuit breaking, streaming and concurrency. The Mermaid diagram and every rule below describe the current implementation.

# Architecture

```mermaid
flowchart TB
    subgraph client["Your App / OpenCode"]
        direction LR
        r1["Request 1"]
        r2["Request 2"]
        r3["Request 3"]
        rest["..."]
    end

    subgraph saros["Saros :3000"]
        direction LR
        ks["Key Selector<br/>round-robin + failover"]
        cb["Circuit Breaker<br/>threshold + cooldown"]
        fw["Request Forwarder<br/>timeout + SSE"]
        ks --> cb --> fw
    end

    subgraph keys["API keys"]
        direction LR
        ka["Key A<br/>sk-abc…"]
        kb["Key B<br/>sk-def…"]
        kc["Key C<br/>user_…"]
    end

    oc["OpenCode-Go API<br/>opencode.ai"]
    cc["CommandCode API<br/>api.commandcode.ai"]

    r1 --> ks
    r2 --> ks
    r3 --> ks
    rest --> ks
    fw --> ka
    fw --> kb
    fw --> kc
    ka --> oc
    kb --> oc
    kc --> oc
    ka --> cc
    kb --> cc
    kc --> cc
```

## How Request Distribution Works

Here's how Saros picks which API key to use:

### Usage-Weighted Rotation

Saros polls each key's quota endpoint and weights rotation by **remaining
monthly** quota — but the monthly number it weighs is the one implied by the
**tightest quota window**, not the calendar-month counter alone. Each window is
a fraction of the monthly allowance (5-hour = 20%, weekly = 50%, monthly =
100%), so every window's percent is scaled onto the monthly scale and the
largest one becomes the effective usage:

```
effective = max(monthly%, 0.5 × weekly%, 0.2 × rolling%)
weight    = 100 − effective
```

A key with monthly 10% but weekly 99% is really at 49.5% of the month
(`max(10, 49.5, 0)`) and weighs 50.5, while a key with monthly 20% and weekly
10% weighs 80 — the healthy key gets the traffic, even though the monthly
counter of the strained key looks roomier. When no shorter window is tighter
(monthly 28%, weekly 2%, rolling 0%), the effective usage is still 28% and the
weight is the old 72. `saros-proxy usage` and `/health` keep showing the
monthly percentage; only the rotation weight uses the combined number.

If key X is 30% into its monthly allowance and key Y is 70%, 10 requests are
distributed 7 → X and 3 → Y — proportional balancing, not hard cutoffs, so
neither key absorbs the full load when the other runs low.

The number Saros compares is always a percentage of that key's **own provider
monthly budget**, never absolute capacity:

| provider | endpoint | what it reports |
| --- | --- | --- |
| OpenCode Go | `GET /zen/go/v1/usage` | `rolling` (5h) / `weekly` / `monthly` as percents |
| CommandCode | `GET /alpha/billing/credits` | `fiveHour` and `weekly` as `used`/`cap` in credits, `credits.monthlyCredits` (remaining) and reset timestamps |

CommandCode's payload has no explicit monthly cap. The parser **infers** it
from the window caps (the 20% / 50% / 100% ladder is OpenCode Go's documented
plan shape; for CommandCode the 14/35 ratio was measured against its
dashboard): monthly cap = 2 × `weekly.cap`, falling back to 5 ×
`fiveHour.cap` when the weekly window is absent. The candidate cap is only
accepted when the credits agree with it — `credits.monthlyCredits <= cap` and
`cap − monthlyCredits >= max(weekly.used, fiveHour.used)`; otherwise the
fallback is tried and, if it also disagrees, the response is treated as
unusable (the previous usage state is kept rather than branding a broken
derivation as 0% usage). A payload without `monthlyCredits` reports the
monthly metric as unavailable (`n/a` in `saros-proxy usage`). Both parsers
emit the same 0-100 percent scale, so a mixed pool compares like with like.
Two consequences worth knowing:

- **The tightest window is the weight; a spent window still excludes the key.**
  Monthly 10% with weekly 99% weighs 50.5, not 90. A key with any 5-hour,
  weekly or monthly window at 100% weighs 0 and is not selected while another
  key has room — otherwise it would keep receiving traffic and failing
  upstream. `/health`'s `usagePercent` is the monthly number.
- **Percent is all there is.** OpenCode Go publishes percents only — no counts,
  no caps — so "remaining capacity" in tokens or dollars cannot be derived.

- Refreshed in the background every 60s (stale data keeps working).
- Keys without usage data take the **median of the other keys' non-exhausted
  weights**, not plain round-robin. Round-robin is only the fallback when no
  key has usage data at all (or when every key is exhausted and a request must
  share one).
- A key whose account has no plan for its provider (403 `EntitlementError` /
  `upgrade_required` from the usage endpoint) is dropped from rotation without
  tripping the circuit breaker, and returns as soon as a later refresh sees it
  working. `/health` reports `entitledCount`.

### Token Accounting

Every forwarded response's token usage is recorded per key: streaming requests
get `stream_options: {"include_usage": true}` injected (unless the client set
the option itself), and the final `usage` chunk — or the top-level `usage`
object for non-streaming bodies — is booked against the key that served the
request. Totals are persisted to `~/.config/saros/token-usage.json` (debounced
atomic writes) and shown by `saros-proxy usage`.

This is the fallback signal: when a provider has no quota endpoint, or its usage
call fails, absolute token totals and request counts per key are what
`saros-proxy usage` can still show.

### Circuit Breaker

Keys that return auth/quota errors (`401`, quota `4xx/5xx`) enter a cooldown
and are lazily re-enabled after it expires — or immediately by a successful
response through the same key, which happens when tier 2 shares one key between
concurrent requests and only one of them fails. Timeouts and connection errors do
**not** disable keys — they are shared-upstream failures, so Saros keeps
cycling instead of locking up with "all keys unavailable".

### Concurrent Request Safety

Saros tracks which keys are currently in use. A key handling a streaming request won't get assigned another one until it finishes. No double-booking.

# What the proxy does *not* enforce

Two kinds of upstream quota are visible in the provider documentation but are **not** modelled by Saros, on purpose — the proxy rotates keys and reasons about keys, not about what a single model or plan allows:

- **Model-level free tiers (CommandCode).** `glyph-cluster:free` is capped at 100 requests/day, `beam:free` has no daily cap, and the `laguna-s-2.1-free` tiers cost no credits. Saros counts tokens per key (`token-usage.json`) and per model, but it does not refuse a request because a *model* reached its daily free quota — the upstream returns the error and the key's circuit breaker decides what happens next.
- **Plan windows (OpenCode Go).** The Go plan meters each model against `5-hour — 20% of the monthly limit`, `weekly — 50%` and `monthly — 100%`. What was consumed is what feeds weighted rotation (see [Usage-Weighted Rotation](#usage-weighted-rotation)), but the proxy does not refuse a request because a model crossed a window: the upstream returns the error and that is what the client sees.

Both are documented here so the behaviour is not mistaken for a bug. Requests through the alternate OpenAI/Anthropic surfaces (`/v1/responses`, `/v1/messages`) and through the decision endpoint (`/v1/systemone`) are forwarded and counted: streamed usage nested under `response.usage` (Responses), the counts Anthropic splits between `message_start.message.usage` and `message_delta.usage` (Messages), and the `input_tokens`/`output_tokens` shape are booked like any other call — with one exception: Anthropic **cache** counters (`cache_read_input_tokens`, `cache_creation_input_tokens`) are not counted, so prompt-cached Messages traffic is under-booked on the prompt side.

---
