# Troubleshooting

What to check, in order, when a request fails or a harness does not see the proxy.

# Troubleshooting

## Check proxy health

```bash
curl http://127.0.0.1:3000/health
```

Returns JSON with key counts, active requests, and circuit-breaker state.

## View logs

CLI commands (`status`, `start`, `usage`, …) and a foreground `serve` render
each log record as one human line: `·` info on stdout, `⚠` warning and `✗`
error on stderr. The line is the message plus, when the record carries them, a
gray tail with the public request fields
`status · keyLabel · provider · durationMs · requestId`. Nothing else from the
logger reaches the terminal:

```bash
saros-proxy status
```

Parsing the output from a script? Set `SAROS_LOG_JSON=1` to force the raw
NDJSON format in any mode:

```bash
SAROS_LOG_JSON=1 saros-proxy status
```

The daemon child, `daemon.log` and the systemd journal are always NDJSON
(`SAROS_DAEMON=1`, or `NODE_ENV=production` on `serve` — which is what the
systemd unit and the Docker service use); those lines are never rendered for a
terminal. Other commands stay human even when `NODE_ENV=production` is
inherited.

## See which key and provider served a request

Responses served by an upstream key carry three debug headers:

| Header | Example | What it is |
|---|---|---|
| `X-Proxy-Key-Label` | `primary` | Which key was used |
| `X-Proxy-Provider` | `commandcode` | Provider of that key (`opencode-go` or `commandcode`) |
| `X-Proxy-Request-Id` | `550e8400-e29b-41d4-a716-446655440000` | Unique ID for log correlation |

```bash
curl -s -D - http://127.0.0.1:3000/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-4","messages":[{"role":"user","content":"Hello"}]}' | grep -i x-proxy
# X-Proxy-Key-Label: primary
# X-Proxy-Provider: opencode-go
# X-Proxy-Request-Id: 550e8400-e29b-41d4-a716-446655440000
```

`X-Proxy-Provider` reports the configured provider of the key that actually served the request. The credential prefix is not re-inferred at routing time: an explicit `provider:` in `config.yaml` wins, so a key declared `provider: commandcode` is sent to CommandCode and reported as `commandcode` even with an `sk-…` credential. For a pinned `model@provider` request the value equals the suffix because the selected key belongs to that provider — not because the header parses the model id.

These headers are emitted only on successful responses served by an upstream key (any 2xx, plus `304`, which comes back with no body). The local routes (`GET /health`, `GET /v1/models`, `GET /zen/go/v1/models`, `GET /debug/recent`) and the local 400/413/429 rejections carry none. The proxy's own error responses — 503 no key, 502 retries exhausted, the 502 synthesized for a bodyless stream, and a forwarded 4xx it re-serializes — omit them even when a key was involved: use the body's `requestId`, and `/debug/recent` still records the `keyLabel`. `/v1/models` is answered by the catalogue handler (`models-fetcher`, no key selected, no provider attribution), which is why it is outside the header contract.

Browser clients can read the three headers: the CORS middleware lists them in `Access-Control-Expose-Headers`.

## Inspect the last requests

```bash
curl -s http://127.0.0.1:3000/debug/recent | jq
```

`GET /debug/recent` returns `{capacity, count, entries}` with the last 200 proxied requests, oldest first. Each entry mirrors the `evt:"request.complete"` log line: `requestId`, `at` (ISO, when the response was produced — for a stream that is its headers, not the end of the stream), `method`, `path`, `model`, `provider`, `keyLabel`, `status`, `durationMs`, `stream`, `attempt`. It lives in memory only and never stores keys, headers or bodies — only the public key label — so it starts empty on restart.

Disable it with `SAROS_DEBUG_BUFFER=0`: the endpoint answers `404` and no entry is kept. Like `/health`, it is unauthenticated and metadata-only: `requestId`, paths, models, providers, key labels, status and timing — never keys, headers or bodies. It is designed for the loopback bind; a deployment reachable from the network (including a container/port binding beyond `127.0.0.1`) exposes those request paths, model names and key labels to anyone who can reach the port.

## Common issues

| Symptom | Likely cause | Fix |
|---|---|---|
| `No valid API keys configured` | Missing or bad keys | Check `keys` in config.yaml or `OPENCODE_GO_KEYS` |
| `ECONNREFUSED` on startup | Port already in use | Change port or kill the existing process |
| `504 Gateway Timeout` | Upstream too slow | Increase `requestTimeoutMs` |
| `All API keys are temporarily unavailable` | All keys disabled by circuit breaker | Wait for cooldown or check upstream status |
| Upstream `403` with `error code: 1010` | Cloudflare in front of the provider rejected the `User-Agent` the client sent | Saros sets the provider's own identity (`cli`); if you see this, the request bypassed the proxy or a provider lost its `extraUpstreamHeaders` |
| CORS error | Client origin not allowed | Add it to `allowedOrigins` in config |

---
