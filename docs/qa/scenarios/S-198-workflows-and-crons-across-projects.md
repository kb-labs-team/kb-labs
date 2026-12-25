---
id: S-198
title: Projects — Keep workflow and cron runs within their project
persona: solo-developer
area: workflows
priority: P1
status: planned
release: true
modes: [local, secured]
surfaces: [cli, studio, api]
---

## Goal

Run workflows and scheduled work for multiple repositories while keeping
definitions, executions, history, and logs scoped to each project.

## Prerequisites

- [ ] Projects A and B are registered and have different workflow definitions and cron schedules.
- [ ] Both projects have workflow storage configured and the gateway can start their runtimes.

## Steps

| # | Action | Expected |
|---|---|---|
| S-198.1 | From Project A, run its workflow and then run `kb workflow runs list --json`; repeat from Project B | Each command runs that project's workflow and lists its run ID and workflow ID. Neither project's list includes the other project's run. |
| S-198.2 | Inspect each run's detail and step logs using `kb workflow runs view <run-id>` | The run output and captured logs contain only that project's fixture data and are stored in that project's runtime history. |
| S-198.3 | Create and enable a cron in Project A, then inspect `kb workflow crons list --json` from both project roots | Project A lists the enabled cron; Project B does not list it. Each cron targets a workflow in its own project. |
| S-198.4 | Advance the scheduler through Project A's due time and inspect both project histories and Studio's shared-project Crons and Runs views | Exactly the Project A scheduled run appears in A's history and views; B shows no cron or run from A. Logs are available only while viewing A. Studio's single sidebar project selector scopes both pages. |
| S-198.5 | Register Projects A and B; set `KB_PROJECT_ID` to B, then run an installed plugin command and `kb workflow run` from A's isolated git worktree | Each command and project-scoped config use A's registered project ID while the CLI cwd remains the worktree path, including when a secured Host executes the plugin. Workflow API requests use A's ID; the conflicting environment value cannot select B. A Host rejects a supplied working directory belonging to another project or outside the selected project before executing the plugin. |
| S-198.6 | From a workflow step in the worktree, run `kb project show --json` and a platform CLI command | `KB_PLATFORM_ROOT` points to the installed platform, `KB_WORKSPACE_ROOT` points to the worktree, and the command resolves the owning project ID. |
| S-198.7 | Register a repository root, then a project directory inside another repository; run plugin commands from their worktrees, including a path inside and outside the registered subdirectory; then run from an unregistered or bare repository | Each registered worktree path inside its registered project resolves to that project. A path outside a registered subdirectory, an unregistered repository, and a bare repository return `KB_PROJECT_UNKNOWN` with a `kb project add <path>` hint. |
| S-198.8 | Modify tracked and untracked files in a workflow task worktree, then restart the workflow daemon and inspect its startup logs | The daemon retains the worktree and reports its workspace ID, `preserved` status, absolute path, and retention reason. Active, clean, dirty, and ignored-only worktrees remain available for recovery. A provisioning failure leaves an existing worktree available for recovery. |
| S-198.9 | Save `platform.adapters.storage` and `platform.adapterOptions.storage` with `kb config get --scope platform <key> --json`, run `kb marketplace unbind storage --json`, confirm `kb marketplace slots --json` reports real `@kb-labs/adapters-fs` at `$KB_HOME/state/<project-id>/storage`, write a valid legacy run at `$KB_HOME/state/<project-id>/storage/workflows/<run-id>.json`, restart the workflow daemon and inspect that project's run history, then restore the saved platform storage settings and restart the host | The daemon copies the validated legacy run into the project's scoped history. The legacy source remains intact and the run appears once in that project's history. The prior platform storage settings are restored after the case. |
| S-198.10 | Repeat with an explicit/custom storage path, malformed or mismatched run record, and symlinked legacy run file; inspect project history and source files | The importer skips unsafe or invalid records and declines ambiguous custom storage. It never follows symlinks, overwrites conflicting scoped history, or modifies legacy source bytes; no other project's history is added. |
| S-198.11 | Keep Project A's workflow runtime warm with an enabled cron and a queued run, remove A's registration through Studio, then register the same path again | Project A keeps its public project ID and state directory. Cron submissions, retries, and dequeue from the removed registration do not start after removal or after re-registration. The old queued run and history remain readable but are not consumed by the new runtime. `kb workflow runs rerun <run-id>` creates a separate new run with the source inputs; it does not resume the old queued run. Project B remains unaffected. |
| S-198.12 | Disable Project A while its runtime is warm, then advance its cron due time, retry an existing job, and request a new workflow execution | No new project work starts while A is disabled. The affected request or schedule shows an actionable unavailable-project error; existing in-flight work may finish, Project B remains unaffected, and A's state and history are preserved. Re-enabling A resumes only work owned by the same registration. |
| S-198.13 | From a registered project, run `kb workflow runs list --gateway-url <untrusted-gateway-url> --json` without a trusted binding to that Gateway | The command fails with `KB_RUNTIME_WORKFLOW_PROJECT_ID_REQUIRED` and a hint to use the configured local or verified installed Gateway without the override. No workflow request is sent with a local project ID. |
| S-198.14 | From a registered project or its worktree, run `kb workflow runs list --gateway-url <configured-host-url> --json` against the installed Host | When the Host identity matches the installation receipt and its authenticated project record has the same ID and registered root, the command lists the project's runs. A mismatched identity, root, status or inaccessible record prevents the workflow request. |
| S-198.15 | Attempt to migrate a v1 project registry while an old writer is active, then repeat when its termination and exclusion cannot be established | Migration refuses to change the registry or project state and reports the need for verified offline cutover. A paused or untracked old writer cannot be treated as stopped based on PID age or a process-list snapshot. |
| S-198.16 | After establishing an exclusive offline cutover, migrate a backed-up v1 registry, restart the supported Host and CLI, and attempt to write with a v1 binary | The migrated registry preserves public IDs, paths and history, and assigns one stable registration identity per existing registration. Old binaries reject the new schema. Interrupted migration leaves a recoverable, validated registry or the original backup. The system does not resume unverified queued work. |
| S-198.17 | Provision a fresh v2-only registry in an exclusively controlled root, then attempt provisioning in a root whose ownership or prior writers cannot be established | The fresh registry uses the shared writer and admission lock from its first write. Ambiguous roots are left unchanged with an actionable error. A v1 writer cannot overwrite or silently create a competing registry in the v2 root. |
| S-198.18 | Capture an admission request for an active registration, disable and re-enable the project, then deliver that deferred request | The deferred request cannot start work. A newly authorized request for the same registration can proceed. Removal and re-registration also invalidate all requests bound to the removed registration. |
| S-198.19 | Pause a legacy writer after it reads a missing registry at either proposed public destination, then attempt v2 publication there | Publication refuses to replace the occupied destination. The legacy writer can finish without overwriting a v2 registry. A failed publication preserves the conflicting root for recovery. The private staging path must remain exclusively controlled until publication. |
| S-198.20 | Open a project whose history includes a queued run from before workflow runs recorded their registration, then inspect and explicitly rerun it | The old run and its inputs remain readable. The worker does not start the old queue entry. `kb workflow runs rerun <run-id>` creates a new run under the active registration with the original inputs. |
| S-198.21 | Start Project A’s cron scheduler, move A’s directory aside, replace A’s former path with a symlink to registered Project B, and advance A’s cron due time | A’s cron reports `KB_PROJECT_RUNTIME_IDENTITY_MISMATCH` in its failure log. The cron creates no run in either project. Project B can still submit its own cron. |

## Dependencies

- S-002, S-044, S-055, S-184 and S-187 cover individual workflow, cron,
  Studio, and installed-project behavior. This case verifies the two-project
  boundary through the full run and log lifecycle.
