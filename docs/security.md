# Security

Threat model of the at-rest encryption, reporting a vulnerability and the guarantees Saros does not make.

# Security

For vulnerability reporting, see [SECURITY.md](../SECURITY.md).

## Threat model for API keys at rest

The envelope protects the key **file**. It does not make a credential
unreachable by code running as the same user — every option below ultimately
hands the plaintext to the proxy process, which that code can inspect.

| Scenario | Plaintext config | `enc:v1` + `SAROS_PASSPHRASE` | `enc:v1` + OS store | `enc:v1` + TTY prompt |
|---|---|---|---|---|
| Config file copied to another machine/user | No protection | Protected (passphrase not in the file) | Protected (DPAPI/Keychain is user-bound) | Protected |
| Dotfile sync / cloud backup / git accident | Leaks | Protected | Protected | Protected |
| Backup of the config directory only | Leaks | Protected only after deleting `config.yaml.backup` (the migration backup is plaintext) | Same caveat | Same caveat |
| Shoulder surfing the config file | Leaks | Protected | Protected | Protected |
| Another local process **running as the same user** | Reads the file | Can read the env (`/proc/<pid>/environ`) | Can call the same OS CLI / read the same DPAPI blob | Can read the terminal or memory |
| Malware running as the same user | Reads the file | No protection | No protection | No protection |
| Root / Administrator | Reads the file | No protection | No protection (may impersonate the user) | No protection |
| Offline brute force of a stolen config | N/A | scrypt N=2^15 slows guessing; strength = passphrase entropy | Same | Same |
| Passphrase visible in `ps`/shell history | N/A | Avoid `SAROS_PASSPHRASE=… command`; export it or use systemd-creds | `secret set` on macOS passes `-w` on the command line briefly | Typed hidden, not echoed |

Practical guidance:

- Use the OS store for an interactive workstation; it avoids the passphrase
  being present in every child process environment.
- Use `SAROS_PASSPHRASE` for containers/systemd; prefer `systemd-creds` (recipe
  above) over a unit-file `Environment=` line.
- The passphrase must be high entropy and independent from the API keys; the
  envelope only makes an offline attack expensive, not impossible. `secret set`
  warns below 12 characters; no length is enforced.
- `keys encrypt` writes `<config>.backup` (0600) once, as a copy of the file
  before sealing: it holds the plaintext keys that are about to be sealed, plus
  the ciphertext of any entry that was already sealed, so it cannot recover a
  forgotten passphrase. `keys rm` and `keys replace` reuse the same one-time
  copy, but theirs holds whatever the file had at that moment — plaintext on a
  plaintext config, ciphertext on an encrypted one. Delete it after the first
  successful boot, or use `--no-backup`. Any directory/dotfile backup taken
  before that deletion contains the original keys.
- `saros-proxy secret status` shows which source would win and never prints a
  value.

## Other controls

- HTTPS-only upstream (SSRF prevention)
- API key masking in logs, plus envelope/passphrase redaction patterns and
  pino redact paths for `passphrase`, `secret`, `secretValue`, `masterKey`,
  `encryptionKey` and `SAROS_PASSPHRASE`
- CORS origin validation
- Rate limiting: 100 req/min per IP (hardcoded)
- Non-root Docker container

---
