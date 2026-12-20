---
name: kb-labs-dev-stand
description: Set up, run, inspect, and use the isolated local KB Labs workspace development stand with Studio. Use for contributor checkouts, parallel local stands, or diagnosing this stand's startup and services.
---

# KB Labs workspace development stand

Use the dedicated workspace recipe for developing and exercising the platform
from this checkout. Run commands from the workspace root. This skill applies to
`.kb/devservices.stand.yaml` and `scripts/dev-stand.sh`; it is not a guide to
deploying or operating a production installation.

## Prerequisites and setup

Check that Node.js 24.x, Corepack, and Go 1.25 or newer are available. The
workspace pins pnpm 11.4.0, invoked through Corepack; Go tools select toolchain
1.26.12. On a clean checkout, run:

```bash
scripts/dev-stand.sh setup
```

`setup` installs the frozen pnpm lockfile, runs `bootstrap.sh`, builds the
workspace through `kb-devkit run build`, and starts the stand. The first start
prepares the local-only `GATEWAY_INTERNAL_SECRET` automatically when it is not
already supplied by the process environment or workspace `.env`; do not ask
the developer to copy a secret into the config. Keep local secrets and runtime
state private, and never print or paste their values into chat or logs.

For subsequent runs, `scripts/dev-stand.sh start` starts without installing or
building. Use `scripts/dev-stand.sh stop` to stop it and `scripts/dev-stand.sh
status` to inspect service state. The stand has two services: workspace Host
(Gateway, Marketplace, and State) and workspace Studio with hot reload.

The root `package.json` also provides `pnpm dev:start`, `pnpm dev:restart`,
`pnpm dev:stop`, `pnpm dev:status`, and `pnpm dev:logs` aliases. They route
through the same stand script. Set `KB_DEV_STAND_NET_OFFSET` in the command's
environment when using an alias with a non-default offset. For service-specific
log output or other `kb-dev` arguments, call `scripts/dev-stand.sh` directly,
for example `scripts/dev-stand.sh logs host --lines 200 --net-offset 20`.

## Use the stand's workspace CLI

Run the CLI built from this checkout through the local `./kb` launcher. It uses
this stand's project registry and platform root, while keeping the caller's
current directory so project-scoped commands resolve the directory you are
working in:

```bash
./kb --help
./kb project list --json
./kb project add /absolute/path/to/project --json
cd /absolute/path/to/project
/absolute/path/to/workspace/kb project show . --json
```

Replace `/absolute/path/to/workspace` with the checkout that owns `kb`, and
`/absolute/path/to/project` with the project
directory you want to register. Registration is explicit; the launcher does
not add the workspace or another directory to the stand registry. From a
project directory outside the workspace checkout, invoke the launcher by its
workspace path as shown above. The launcher reads the running stand's network
offset from its local state. Set `KB_DEV_STAND_NET_OFFSET` or pass
`--net-offset N` after `kb` to select another stand, for example
`./kb --net-offset 20 project list --json`.

This command runs the workspace-built CLI directly; it does not install or
replace a global `kb` executable. To run the regular globally installed
platform CLI, invoke that separately and be aware it may use the developer's
normal `~/.kb` registry.

## Port isolation

The default network offset is `0`. For another concurrently running stand,
create a separate worktree first: `kb-dev` keeps PID, lock, and log state under
the checkout's configured `.kb/tmp/stand` and `.kb/logs/stand`, shared across
offsets. A different offset alone does not isolate those files, and stands in
one checkout can interfere with each other's lifecycle. In each worktree,
choose a free integer offset if needed to avoid TCP port collisions, and pass
the same value to every lifecycle operation for that stand:

```bash
scripts/dev-stand.sh setup --net-offset 20
scripts/dev-stand.sh status --net-offset 20
scripts/dev-stand.sh stop --net-offset 20
scripts/dev-stand.sh start --net-offset 20
```

Alternatively, set `KB_DEV_STAND_NET_OFFSET` in the shell for commands where
you omit the flag. The script passes the offset to `kb-dev`, which shifts TCP
ports; Studio proxies to the corresponding shifted Host port. An offset
separates TCP port numbers only; it does not create another state directory.
Use the Studio and Gateway URLs printed at startup. Keep the offset consistent
for status, stop, and restart so `kb-dev` addresses the intended process set.

## State and isolation

The stand config explicitly runs Host with `KB_HOME` set to
`<workspace>/.kb/dev-stand/home`; the machine-level project registry therefore
uses that location instead of the developer's normal `~/.kb` registry. Other
platform data is also stored under the checkout: the workspace config points
SQLite and analytics files into `.kb/data`. Do not assume all Host data lives
under `KB_HOME`. These paths are checkout-local, so a separate worktree is
needed when concurrent stands must not share platform data. The stand's
service logs and PID files are under `.kb/logs/stand` and `.kb/tmp/stand`.

The generated launcher secret is held in the workspace's private
`.kb/v2/secret-state.json`; it is distinct from Host's `KB_HOME`. Do not inspect,
copy, commit, or delete it as a troubleshooting shortcut. Startup diagnostics
are designed to redact secret-like values; still review output before sharing
it externally.

## Local secrets (SOPS + age)

`scripts/dev-stand.sh` automatically injects decrypted dev secrets into process
RAM (via `sops exec-env`) for `setup`, `start`, `restart`, and `kb` when all
three of the following are available:

1. `sops` is on `PATH`.
2. The dev-only age key exists at `${SOPS_AGE_KEY_FILE:-~/.config/sops/age/dev.txt}`.
3. The encrypted file `kb-labs-infra/secrets/local-workspace.enc.yaml` is found
   via `KB_SECRETS_FILE`, next to `$ROOT`, or next to the primary checkout
   resolved from `git rev-parse --git-common-dir` (so linked `git worktree`
   checkouts work without copying `.env`).

It never prints anything to stdout (keeping `./kb ... --json` output clean) and
never writes a `.env` file to disk. Always keep dev stands and agents scoped to
`dev.txt` — never `keys.txt` — so `stage`, `prod`, and `github-*` secrets stay
cryptographically isolated.

Overrides:

- `KB_SECRETS_FILE` — explicit path to an encrypted `sops` file.
- `SOPS_AGE_KEY_FILE` — explicit path to the age identity file (defaults to `~/.config/sops/age/dev.txt`).
- `KB_SECRETS_DISABLE=1` — bypass automatic SOPS injection and rely solely on the caller's environment / `.env`.

If `sops`, `dev.txt`, or `kb-labs-infra` is unavailable (for example, in CI or a
contributor machine without the private infra repo), `scripts/dev-stand.sh`
falls back silently to the process environment and workspace `.env`.

## Use Studio

Open the Studio URL printed by `setup` or `start`. Before adding a project,
Dashboard should report Gateway healthy and Projects should show no registered
projects. Use **Add project** to register an isolated fixture directory when
you want to exercise project workflows. The workspace checkout is not
implicitly registered. Select the fixture in Studio, open its Workflows page,
and run its deterministic workflow if it provides one. Project registration
should not require editing files in the fixture; keep test data disposable and
separate from the workspace checkout.

## Diagnose the stand

Start with the stand-scoped status and the managed service logs:

```bash
scripts/dev-stand.sh status --net-offset 20
./tools/kb-dev/kb-dev doctor --config .kb/devservices.stand.yaml
./tools/kb-dev/kb-dev diagnose --config .kb/devservices.stand.yaml --net-offset 20
./tools/kb-dev/kb-dev logs host --lines 200 --config .kb/devservices.stand.yaml --net-offset 20
./tools/kb-dev/kb-dev logs studio --lines 200 --config .kb/devservices.stand.yaml --net-offset 20
```

Replace `20` with the selected offset, or omit it when using the default.
`doctor` accepts `--config` and checks the configured base ports; it does not
apply `--net-offset` to those port-conflict checks, so use it only when the
stand uses the base ports. `diagnose` and `logs` load the configured manager
and honor the offset; `diagnose` captures bounded status and log tails, while
`logs` shows a service's process output. Preserve useful diagnostic evidence
before restarting. If startup reports an occupied port, choose another free
offset within that worktree rather than killing an unrelated process or
changing shared port assignments. After a successful start, confirm both
services with `status` and open the printed Studio URL.

Do not invoke service entrypoints directly with `node`; let `kb-dev` supervise
processes and health checks through the stand script or the explicit config
commands above.

### Diagnosing missing dev secrets

Inspect key names without decrypting, or verify that a specific key is present
without printing its value:

```bash
../kb-labs-infra/scripts/secrets.sh list local-workspace

SOPS_AGE_KEY_FILE=~/.config/sops/age/dev.txt \
  ../kb-labs-infra/scripts/secrets.sh run local-workspace -- \
  sh -c 'test -n "$KEY_NAME" && echo set || echo missing'
```

Never print, log, or paste decrypted secret values or private key files. When
troubleshooting a linked worktree where SOPS injection seems skipped, verify
that `command -v sops`, `~/.config/sops/age/dev.txt`, and
`git rev-parse --git-common-dir` resolve to a sibling `kb-labs-infra` checkout
(or pass `KB_SECRETS_FILE` explicitly).
