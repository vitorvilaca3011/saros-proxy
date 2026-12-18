# Difficulties: symptom, cause, and what avoids it

Every entry below cost real debugging time at least once. They are ordered by how often they reappear,
and each one names the code that implements the fix so a reader can check it instead of trusting the
prose.

## A `502` with no useful upstream message

**Symptom.** A request fails with `502` and the proxy log shows `UND_ERR_NOT_SUPPORTED`, or nothing at
all. curl with the same body works.

**Cause.** `Expect: 100-continue` — curl adds it to any large body, and .NET's `HttpClient` can add it
too. Node's `fetch` (undici) refuses the header before sending a byte, so the failure is classified as a
network fault, retried on another key, and finally reported as 502.

**Avoided by.** `buildUpstreamHeaders` in `src/proxy.ts` skips hop-by-hop headers and `expect` together.
If you add a header to that function, keep the skip list intact. The guard is a unit test
(`drops Expect: undici refuses the header and the request never reaches upstream` in
`test/proxy.test.ts`): it builds a `Headers` with `Expect: 100-continue` and asserts the header is gone
while every other one survives. That is enough because the failure is entirely local — undici throws
before the first byte, so no server is involved.

## A `400` that follows the key instead of the request

**Symptom.** The same body answers `200` sometimes and `400 invalid_request_error` other times; the
error names `param: reasoning_effort`.

**Cause.** Rotation. CommandCode validates `reasoning_effort` against
`off|low|medium|high|xhigh|max`; OpenCode-Go forwards whatever it is given. A harness sending `minimal`
succeeds until the request lands on a CommandCode key, and then it fails with a `RequestFault` — which is
deliberately not retried, because retrying cannot help.

**Avoided by.** Rewriting `reasoning_effort` before the request leaves: known aliases are remapped, a
value with no alias is removed from the body, and the adjustment is logged
(`reasoning_effort not accepted upstream, adjusted`, `src/proxy.ts`). A log line, not a stack trace —
and if a `400` still arrives, `bodyPrefix` on the `upstream.error` row carries the upstream message.

## `400 MissingSessionID` from opencode.ai

**Symptom.** A key that works in one harness answers `400 MissingSessionID` from a script or another
client.

**Cause.** OpenCode-Go wants a stable per-conversation `x-opencode-session`. It checks that header
*before* the credential, so the same key looks dead.

**Avoided by.** Saros derives the header from the conversation (model + first user turn) when the client
omits it, and forwards a client-supplied value untouched. When probing a credential by hand, send it.

## `400 session_id_required` from api.commandcode.ai

**Symptom.** CommandCode requests answer `400 session_id_required` instead of reaching the model.

**Cause.** Since 2026-12-23 00:00 UTC the CommandCode provider API requires a conversation id in
`CommandCode-Session-Id` (1..256 printable ASCII characters, the same value for the whole conversation)
on `/provider/v1/chat/completions`, `/responses` and `/messages`.

**Avoided by.** Saros sends the header on every CommandCode request: it forwards a valid client value
verbatim, accepts CommandCode's documented fallback headers (first valid value by Saros's preference
order — specific headers before generic ones; invalid values are skipped and invalid session headers
are dropped from the forwarded request), or derives a stable id from the conversation
(`conversationSessionId` in `src/proxy.ts`, reading `prompt_cache_key`, the first user message, or the
Responses `input`). On `/v1/responses` with `previous_response_id` and a short `input` (for example
only `function_call_output`), each turn carries only the new delta so the derived id changes per
request: the client must send a session header (or a stable `prompt_cache_key`). When probing by hand,
send the header.

## The model catalogue is cold for the first seconds after boot

**Symptom.** Right after a restart, a bare model name is routed to the wrong provider and comes back
`400`, then works a minute later.

**Cause.** `catalogCache`/`resolveNativeId` are filled by `fetchCatalog`, which the boot path does not
call. `assets/models.json` is the *served* catalogue for `/v1/models` — a different object — so its
presence proves nothing about the per-provider cache.

**Avoided by.** Staying non-committal (`maybe`) instead of answering `no` while the cache is cold, and
warming it in the background on the first affinity question (`modelAffinityByName` in
`src/providers/commandcode.ts`). Answering `no` there would route a CommandCode-only model away from
CommandCode for the first seconds after boot.

## A wall of identical `400`s with no cause in the log

**Symptom.** The daemon log shows many `status: 400, kind: streaming` rows and no body; the client says
"the model disappeared".

**Cause.** `logUpstreamError` writes `bodyPrefix` only for `kind: 'standard'`. A streaming 4xx arrives
as `{status, keyLabel, durationMs}` with no reason at all.

**Avoided by.** `SAROS_CAPTURE_4XX=1`, which writes the request body (up to 100 kB) and the upstream error of a
4xx under the state dir (`captureFailedRequest` in `src/proxy.ts`), and by reading the client's own saved payloads
when a harness keeps them (OMP writes `~/.omp/logs/http-400-requests/*.json`). The gap is still there:
the streaming branch logs `{status, kind, durationMs}` and no body. Treat that as a known limitation of
the log, not as evidence that the upstream said nothing.

## A reasoning model answers with empty content

**Symptom.** `finish_reason: 'length'` and `message.content: ''` from a model that works elsewhere.

**Cause.** The model spends `max_tokens` on thinking before writing anything. A 700-token budget for a
document-analysis call is a budget symptom, not a model symptom.

**Avoided by.** Budgeting the reasoning (~4–8k tokens for a document call) and treating empty content
with `finish_reason: length` as a budget failure.

## A key that renders masked but is not

**Symptom.** A test fixture or a config line that appears to hold a 13-character placeholder, and a
conclusion that the key is invalid.

**Cause.** Tool output masks secret-shaped strings. What you read is not what is on disk.

**Avoided by.** Measuring the value in-process (`length`, the product's own predicate) instead of
quoting a rendering. This bit once: a 30-character key rendered as `sk-doc...7890` and sent an
investigation after a bug that did not exist.

## `PROXY_HOST` in `docker-compose.yml` does nothing

**Symptom.** The container still listens on loopback, or a variable set in the compose file has no
effect.

**Cause.** Precedence is CLI > `config.yaml` > env > defaults, and the YAML is applied after the
environment. A mounted `config.yaml` that sets `host:` wins over any `PROXY_HOST`.

**Avoided by.** Using a CLI argument (`command: ["--host", "0.0.0.0"]`), which the image already ends
with. Pair it with `127.0.0.1:3000:3000` on the host: the proxy has no authentication, so a bare
`3000:3000` publishes it to the LAN.

## A test that passes only in one order

**Symptom.** CI's shuffled job fails on a permutation while the suite is green locally, and the failing
test is in a file nobody touched.

**Cause.** Shared process state — a module-level timer, a `process.env` write, or a debounce that
resolves its path when it fires instead of when it was scheduled.

**Avoided by.** Running `--sequence.shuffle` with more than one seed before calling a suite healthy, and
making each case build its own state. A pending write belongs to the directory that was current when it
was scheduled; see `schedulePersist` in `src/model-stats.ts`.

## An installation that loses its harness selection on upgrade

**Symptom.** After an upgrade, pi/omp/dsh stop syncing at boot and no line explains why.

**Cause.** A state file moved between directories (`~/.config/saros` versus the OS-native directory), so
the reader found nothing and fell back to a default.

**Avoided by.** `migrateLegacyHarnessSettings` in `src/cli/harness-sync.ts`: a one-time copy with a
warning that names both paths. The same class of bug applies to every path built by hand — resolve
through `resolveSarosStateDir()` and never through `homedir()/.config`.
