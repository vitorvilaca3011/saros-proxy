# Configuration Reference

Every option can be set via YAML (`config.yaml`), environment variables or CLI flags, plus the key format and at-rest encryption. Priority is CLI > YAML > env vars > defaults.

Every option can be set via YAML (`config.yaml`), environment variables, or CLI flags. Priority: CLI > YAML > env vars > defaults.

## Options

| Option | CLI Flag | Env Variable | Default | Notes |
|---|---|---|---|---|
| `port` | `--port` | `PROXY_PORT` | `3000` | 1–65535 |
| `host` | `--host` | `PROXY_HOST` | `127.0.0.1` | Bind address |
| `upstreamBaseUrl` | — | `UPSTREAM_BASE_URL` | `https://opencode.ai` | HTTPS only |
| `circuitBreakerThreshold` | — | `CIRCUIT_BREAKER_THRESHOLD` | `3` | Consecutive fails before disabling (1–10) |
| `circuitBreakerCooldownMs` | — | `CIRCUIT_BREAKER_COOLDOWN_MS` | `60000` | Cooldown before re-enabling (1000–3600000) |
| `requestTimeoutMs` | — | `REQUEST_TIMEOUT_MS` | `30000` | Upstream timeout (1000–300000) |
| `allowedOrigins` | — | — | `["http://localhost:*", "http://127.0.0.1:*"]` | CORS origins (`[]` = allow all) |
| `keys` | — | `OPENCODE_GO_KEYS` | — | Array of `{label, key, provider?}` |
| `upstreams` | — | — | provider defaults | Per-provider upstream URL overrides (HTTPS only) |
| `config` | `--config` | — | `config.yaml` | Path to YAML config |

## API Key Format

Saros accepts keys from multiple providers. A key must be at least 20 characters and match one of these formats:

| Prefix | Provider | Notes |
|---|---|---|
| `oc_sk_…` | OpenCode-Go | Minted only by OpenCode since the 2026-10 key rotation — definitive |
| `sk-…` | OpenCode-Go or CommandCode | `sk-` is shared by both providers; Saros infers OpenCode-Go unless an explicit `provider` is set |
| `user_…` | CommandCode | Always detected as CommandCode |

**YAML:**
```yaml
keys:
  - label: my-account
    key: sk-your-key-here...            # opencode-go (default inference)
  - label: cc-account
    key: user_your-token-here...        # commandcode (inferred from prefix)
  - label: cc-console-key
    key: sk-your-console-key-here...    # ambiguous prefix → set provider explicitly
    provider: commandcode
  - label: old-account
    key: sk-you...0000
    enabled: false           # retired: kept in config, never used
```

The `provider` field is optional — it wins over prefix inference and is required only when a CommandCode `sk-` console key must be distinguished from an OpenCode-Go key. When keys are encrypted at rest (prefix hidden), the provider from setup time is persisted alongside.

The `enabled` field is optional (default `true`). Setting `enabled: false` retires a key without deleting it: it never enters rotation, is never counted as a failure, and `/health` reports it as `disabledByConfig: true` (the 503 lists it as `disabled_by_config`). A revoked key is usually better retired than deleted — the credential stays for the record and comes back with a one-word edit.

**Managing keys from the CLI:** `keys add` appends an entry, `keys replace` rotates one in place, `keys disable`/`keys enable` toggles the retirement flag, and `keys rm` deletes the node. Each command rewrites the document in place: comments and key order survive, though the serializer may normalize spacing. None of them prints the credential. The key is read from a hidden terminal prompt or from `--key-stdin` (first line) — never from an argument, where `ps` and shell history would record it.

The default follows the file's posture: on a config that already holds `enc:v1:` envelopes, `add`/`replace` seal the new value, after verifying the passphrase against an existing envelope (a mismatch exits 1 before anything is written). On an all-plaintext config the value stays plaintext with the usual boot warning. `--plaintext` forces a raw value into an encrypted config (it warns about the downgrade and points at `keys encrypt` to close it); `--encrypt` seals the value even on a plaintext config — the file then mixes an envelope with plaintext keys, so the next boot requires a passphrase source (`SAROS_PASSPHRASE`, the OS store, or a TTY prompt); `keys encrypt` seals the rest. `add` on its first seal, `rm` and `replace` copy the file to `<config>.backup` next to the target's real path once, byte for byte (a symlinked config backs up the real target, e.g. `real/config.yaml.backup`; `--no-backup` skips it, and `rm --no-backup` is the destructive choice) — that copy is plaintext only when the file was already plaintext. `rm` and `disable` refuse to leave zero enabled keys unless `--force` is given. These commands never restart the daemon: when one answers `/health` on the configured port they print the `saros-proxy restart` reminder.

**Per-provider upstream override (optional):**

```yaml
upstreams:
  commandcode: https://api.commandcode.ai   # default
  opencode-go: https://opencode.ai          # default
```

**Environment variable:**
```bash
OPENCODE_GO_KEYS="account1:sk-xxx,cc:user_yyy"
```

For how a key of each provider is routed, how the two upstreams differ, and what identifies a key
before it is trusted, see [Providers](providers.md).

## API Key Encryption

Keys can be stored as `enc:v1:` envelopes instead of plaintext. An envelope is
`enc:v1:<salt>.<nonce>.<tag>.<ciphertext>`: scrypt (N=2^15, r=8, p=1, 32 B)
derives an AES-256-GCM key, and the AAD binds the envelope version and the key
label, so a ciphertext copied onto another key entry fails authentication.

**Encrypt existing plaintext keys** (the old file is copied to
`config.yaml.backup` once; a second run is a no-op; providers are inferred and
persisted so encrypted keys still route correctly):

```bash
saros-proxy keys encrypt
# or: saros-proxy keys encrypt --config /etc/saros/config.yaml
# or: saros-proxy keys encrypt --no-backup
```

**Add, rotate, retire and remove keys** without editing the file (the key is
read from a hidden prompt, or from the first stdin line with `--key-stdin`;
`ps` and shell history never see it):

```bash
saros-proxy keys add work --provider commandcode
printf '%s\n' "$NEW_KEY" | saros-proxy keys add work --key-stdin --no-probe
saros-proxy keys replace work --key-stdin < new-key.txt
saros-proxy keys disable work       # keep the credential, stop using it
saros-proxy keys enable work
saros-proxy keys rm work --force --no-backup
saros-proxy restart                 # apply the change; the CLI never restarts it for you
```

`add`/`replace` seal the new value when the config already holds `enc:v1:`
envelopes (the passphrase is verified against an existing envelope first);
on an all-plaintext config the value stays plaintext with the boot warning.
`--plaintext` is the explicit downgrade on an encrypted config, `--encrypt`
seals on a plaintext one — the next boot then requires a passphrase source
(`SAROS_PASSPHRASE`, the OS store, or a TTY prompt) because the file mixes
envelopes and plaintext; `keys encrypt` seals the rest. `add` on its first
seal and `rm`/`replace` take the same one-time backup as `keys encrypt` (a
byte copy of the file, so plaintext only if the file was plaintext at that
moment); `rm` and `disable` refuse to leave zero enabled keys unless `--force`
is given.

The backup is written with mode 0600 and, when the file it copies was still
fully plaintext, it **is** the recovery path if the passphrase is lost. On an
encrypted config it is a copy of the ciphertext (plus any entry that was still
unsealed at that moment), so it cannot recover a forgotten passphrase. Delete
it after the first successful boot, or pass `--no-backup` to skip it. A
symlinked config (dotfile setups) is rewritten through its real target — the
link survives and the target is encrypted; the backup lands beside that target
(`real/config.yaml.backup`), not beside the link.

**Cost of the KDF:** the envelope uses scrypt N=2^15, r=8, p=1 (about 32 MiB
and ~70 ms per key on a current laptop). Boot derives the key once per
encrypted entry, so 10 keys add roughly 0.7 s. Raising N to 2^17 (OWASP's
recommendation) multiplies that boot cost by ~4 per key; do it only together
with a migration, and remember that passphrase entropy — not the KDF — is what
an offline attacker attacks first.

**Passphrase sources, first match wins:**

1. `SAROS_PASSPHRASE` — for systemd, Docker and CI.
2. The OS secret store, accessed only through the platform CLI:
   - Linux: `secret-tool lookup service saros-proxy account "$USER"`
   - macOS: `security find-generic-password -s saros-proxy -a "$USER" -w`
   - Windows: PowerShell DPAPI (`CurrentUser`) over
     `%APPDATA%\saros\secret.dpapi`
3. A hidden TTY prompt — foreground `saros-proxy serve` only, never the daemon
   child and never when stdin is not a TTY.

```bash
saros-proxy secret set      # store the passphrase through the OS CLI
saros-proxy secret status   # which source would win + whether the store is populated
saros-proxy serve           # foreground; may prompt if no source is available
```

`secret set` never writes the passphrase to a file and never prints it; it
warns when the value is shorter than 12 characters (scrypt makes guessing
expensive, but passphrase entropy is what actually protects the keys). On
Linux it is stored with `secret-tool store --label="saros-proxy passphrase"
service saros-proxy account "$USER"`; on macOS with `security
add-generic-password -U -s saros-proxy -a "$USER" -w`; on Windows PowerShell
`ProtectedData.Protect(..., 'CurrentUser')` writes the blob.

`secret status` distinguishes an absent entry (`not found`) from an
unavailable keyring (`keyring locked or error`), and the same reason is carried
into the "no passphrase source" boot error — a locked keyring is not reported
as an empty store.

**systemd-creds recipe** (keeps the passphrase out of the unit file and the
environment of the shell). This is a **system** unit recipe — run the encryption
as root, since the host key lives in `/var/lib/systemd/credential.secret`:

```bash
# One-time, as root: encrypt stdin into a host-bound credential.
# (--with-key=auto picks tpm2+host when the TPM is available, host otherwise.
#  "host+user" is not a valid key type, and --user only exists from v256.)
systemd-creds encrypt --name=saros-passphrase --with-key=auto \
  /dev/stdin /etc/saros/passphrase.cred
```

For the `systemd --user` unit created by `saros-proxy autostart install`, use
`Environment=`/`EnvironmentFile=` instead: user credentials need
`systemd-creds --user`, which only exists from systemd v256 (this host runs 255).

```ini
# /etc/systemd/system/saros-proxy.service
[Service]
LoadCredentialEncrypted=saros-passphrase:/etc/saros/passphrase.cred
ExecStart=/bin/sh -c 'SAROS_PASSPHRASE="$(cat "$CREDENTIALS_DIRECTORY/saros-passphrase")" exec /usr/bin/saros-proxy serve'
```

**Behaviour and compatibility:**

- Plaintext keys keep working; startup logs a loud warning and
  `keys encrypt` fixes them.
- A config with `enc:v1:` values and no available source exits `1` with a
  message naming the three options. A wrong passphrase also exits `1` and
  names the key label — never the key or the passphrase.
- `GET /health` reports `"encrypted": true` per key; it never returns the
  ciphertext or the plaintext. The flag is derived from the value being an
  envelope — an `encrypted: true` field on a plaintext entry is stripped, so
  the signal cannot be spoofed from YAML.
- Legacy `enc:scrypt:` keys still decrypt with `OPENCODE_GO_ENCRYPTION_KEY`
  (with a warning); `keys encrypt` leaves them untouched.
- `OPENCODE_GO_KEYS` is always plaintext (CI use) and is not covered by the
  warning.
- Docker can pass `SAROS_PASSPHRASE` or mount a config whose passphrase comes
  from a Docker secret; the container has no OS keyring of its own.

The honest threat model — what each option protects and what it does not — is
in [Security](security.md).

## CLI Flags

```bash
tsx src/index.ts --config my-config.yaml --port 4000 --host 0.0.0.0
```

---
