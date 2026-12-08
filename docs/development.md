# Development

Running the suite, the gates, the bundle refresh, the project layout and the branch model.

## Run tests

```bash
# All tests
npm test

# Just E2E (needs network)
npx vitest run test/e2e.test.ts

# Watch mode
npm test -- --watch
```

## Type check

```bash
npm run lint
```

## Build

```bash
npm run build
```

Output goes to `dist/`.

## Refresh the bundled model catalog

`assets/models.json` is generated — do not edit it by hand. The generator merges models.dev metadata with the live opencode-go and CommandCode catalogs: a model that left upstream leaves the bundle, a model the upstream serves but models.dev does not list still enters with the live name and context window, and a field already in the file survives when models.dev omits it.

```bash
npm run models:refresh -- --dry-run      # print the diff, write nothing
npm run models:refresh                   # rewrite assets/models.json
npm run models:refresh -- --allow-shrink # accept removing more than half of the models
```

A failed fetch — or a 2xx with an empty catalog — aborts before the file is read, and a merge that would remove more than half of the current models aborts unless `--allow-shrink` is given. The write goes through a temp file and an atomic rename, so a crash never leaves a truncated catalog.

## Project structure

```
src/
  index.ts              — Entry point, CLI dispatch, server startup
  proxy.ts              — Hono app, routing, streaming, failover
  proxy-logic.ts        — Pure logic: key selection, circuit breaker
  config.ts             — Config loading from YAML, env vars, CLI
  constants.ts          — All defaults and configuration values
  logger.ts             — Structured logging with Pino + key masking
  providers/            — Multi-provider key abstraction (KeyProvider, adapters, identifyKey)
  models-fetcher.ts     — Upstream model list fetching + caching
  models-sync.ts        — Auto-sync models from upstream to opencode config
  models-catalog.ts     — Single source of truth: loads assets/models.json
  models-refresh.ts     — Generates that catalog (npm run models:refresh)
  cli/
    setup.ts            — Interactive setup wizard
    daemon.ts           — Background process management
    opencode-config.ts  — opencode.json read/write/sync
    harness-models.ts   — Canonical model map + pi/omp shape transform
    harness-sync.ts     — Harness selection settings + multi-harness sync/configure
    harness-state.ts    — Reads each harness file for the overview state
    omp-config.ts       — oh-my-pi models.yml read/write/sync
    pi-config.ts        — pi models.json read/write/sync
    dsh-config.ts       — dsh cordis.patch.yml read/write/sync
    autostart.ts        — Windows/Linux autostart install/uninstall
    ui.ts               — CLI UI abstraction (@clack/prompts wrapper)
    help.ts             — Help text
    update-check.ts     — Version update check
test/
  e2e.test.ts           — End-to-end tests with mock upstream
  cli-setup.test.ts     — CLI setup wizard tests
```

## Branch model

`master` is the default branch and the published one: it is what the repository page
shows and what installs come from. `dev` is the integration/test branch and the one
feature work merges into. A release is a merge of `dev` (through `release/X.Y.Z`) into
`master`; the only thing that publishes is a `v*` tag on a commit that is already on
`master`.

Two layers enforce that: the **Release flow guard** job (its own workflow, so a
docs-only pull request still reports it) fails any PR into `master` whose head is not
`dev`, `release/*` or `dependabot/*`; and a repository ruleset requires a pull
request on `master`, makes that guard a required check, and blocks force-pushes
and deletion.

Because `master` is the default branch, two pieces of repository traffic land there
instead of on `dev`:

- **Dependabot security updates** always target the default branch, whatever
  `target-branch` says in `dependabot.yml` (`target-branch` only steers version
  updates). A security fix therefore opens against `master`; merge it there **and**
  bring the same fix into `dev`. The merge itself will not undo it, but a `dev` that
  never saw the fix keeps the vulnerable dependency, and the next release touches the
  same lines and conflicts — a conflict resolved the wrong way is how the fix is lost.
- **A pull request opened without an explicit base** defaults to `master` and, unless
  its head is `dev`, `release/*` or `dependabot/*`, is rejected by the guard. Open
  feature PRs with `--base dev`: `gh pr create --base dev`.

1. Branch off `dev`, not `master`:
   `git checkout dev && git pull && git checkout -b feat/my-feature`
2. Open the pull request against `dev` — CI runs the full suite there.
3. When a version is cut, bump `package.json` on `dev` through a PR, then run the
   **Cut Release** workflow (Actions → `workflow_dispatch`, input `X.Y.Z`). It
   refuses a version that disagrees with `package.json`, creates `release/X.Y.Z`
   from `dev` and opens the release PR into `master`. That PR is created with the
   workflow token, so its CI run waits for approval and the ruleset blocks the
   merge until someone with write access approves the run.
4. Merging that PR is the release. Tag the merge commit
   (`git tag vX.Y.Z && git push origin vX.Y.Z`): the tag publishes to npm and to
   GitHub Packages, and the publish workflow refuses a tag whose commit is not on
   `master`.

## Contributing

1. Fork the repo.
2. Create a feature branch off `dev`: `git checkout -b feat/my-feature`
3. Commit: `git commit -am 'Add my feature'`
4. Push: `git push origin feat/my-feature`
5. Open the pull request against `dev`.

---
