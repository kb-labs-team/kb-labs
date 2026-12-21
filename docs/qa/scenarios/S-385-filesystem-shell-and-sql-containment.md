---
id: S-385
title: Filesystem, symlink, shell argument, Docker bind-mount, and SQL identifier containment
persona: security-engineer
area: security
priority: P0
status: planned
release: false
modes: [local, secured]
surfaces: [cli, api]
---

## Goal

Eliminate path traversal, symlink escape, shell command interpolation, dangerous Docker host mounts/env passthrough, and SQL JSON dot-path interpolation across runtime APIs and core adapters.

## Prerequisites

- [ ] Unit test harnesses for `@kb-labs/plugin-runtime`, `@kb-labs/adapters-fs`, `@kb-labs/adapters-workspace-worktree`, `@kb-labs/adapters-environment-docker`, and `@kb-labs/adapters-analytics-sqlite`.

## Steps

| # | Action | Expected |
|---|---|---|
| S-385.1 | Attempt `../`, `docs//private/secret.txt` (double-slash denylist bypass), sibling-prefix (`docs-secret/`), absolute path, `\0`, backslash, mixed-case (`.KB/agents/`), and symlink-escape (including newly created files under symlinked parent directories) reads/writes in `createArtifactsAPI` (`path`/`read`/`write`/`list`), `SecureStorageAdapter`, `adapters/fs`, `adapters/workspace-agent` (`workspaceId` and `file.path`), and `plugins/agents` (`POST /run` `workingDir`, search tools, `validatePath`, and `.kb/agents/`, `.kb/kb.config.json`, `.git/hooks/` writes). | All traversal, double-slash, sibling-prefix, absolute-path, null-byte, backslash, mixed-case protected path, symlink-escape, and internal-state overwrite attempts are rejected before touching files outside the contained root directory. `artifacts.list()` recursively traverses regular subdirectories while ignoring symlinks. |
| S-385.2 | Pass shell metacharacters and leading `-` flags to `adapters/workspace-worktree` and `adapters/environment-docker`, request host mounts including ancestors (`/`, `/var`, `/private`, `/private/var/run`, `$HOME`, `.docker`, `.colima`, `.aws`, `.kube`, `.env`, `.npmrc`, symlinked/dangling workspace paths) or case-varied secret/injection env passthrough in `adapters/environment-docker`, and pass malicious JSON dot-paths (`a') OR 1=1--`) or negative/huge `limit` (`-1`, `1e9`) to `adapters/analytics-sqlite`. | `workspace-worktree` invokes `git` via `execFile` argument arrays, rejects option-like refs, and runs `pnpm install` with `--ignore-scripts` and sanitized env. `environment-docker` blocks descendants, ancestors, nearest-existing-ancestor symlinks, and sensitive segments, rejects leading `-` image/container refs (`--`), blocks case-insensitive secret/injection env keys, redacts `-e KEY=VALUE` in error messages, and applies `--user=10001:10001`, `--network=none`, `--read-only`, `--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=64m`, `--memory`, `--memory-swap`, `--cpus`, `--ulimit=nofile=1024:1024`, `--pids-limit=256`, `--cap-drop=ALL`, and `--security-opt=no-new-privileges:true`. `analytics-sqlite` prevents SQL injection and clamps `limit` (`1..10000`) and `offset` (`>= 0`). |
| S-385.3 | Create symbolic links inside a workflow artifact root pointing outside the root (both symlinked parent directories and symlinked target files) and call `FileSystemArtifactClient.produce`, `produceAtomic`, `consume`, `stream`, and `list`. | Every `FileSystemArtifactClient` operation (`produce`, `produceAtomic`, `consume`, `stream`, and `list`) verifies `lstat` and canonical `realpath` containment inside the trusted artifact root, rejecting symbolic links on both reads and writes and skipping/refusing symlinks during directory listing. |
