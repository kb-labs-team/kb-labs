---
id: S-379
title: Monitor VPS hosts, containers, S3 backups, and endpoints via @kb-labs/ops
persona: solo-developer
area: plugins
priority: P2
status: active
release: false
modes: [local]
surfaces: [cli, api, studio, agent]
doc_targets: [deploy/cloud-and-vps, plugins/ops/README.md]
---

## Goal

Monitor configured VPS hosts, Docker containers (root and rootless), S3-compatible backup buckets, and public HTTPS endpoints through a single zero-hardcode plugin (`@kb-labs/ops`) that gives humans visual dashboards in Studio and gives AI agents compact, evidence-rich triage and drill-down tools via CLI/MCP.

## Steps

| # | Action | Expected |
|---|---|---|
| S-379.1 | Configure hosts, SSH env references (`hostEnv`, `userEnv`, `keyPathEnv`), Docker discovery, S3 buckets, endpoints, and thresholds under the `ops` section of `kb.config.jsonc`; invoke commands with missing config/env vars or with per-command overrides (`--host`, `--ssh-key`, `--ssh-user`, `--ssh-host`) | Configuration validates via Zod with safe defaults; overrides take precedence over config/env for a single call; missing config or env vars return a typed error (`code`, `message`, `hint`) without revealing secret values. |
| S-379.2 | Collect a read-only host snapshot over SSH (`ssh` via `ctx.api.shell.exec`) with `docker.discover: true`, `docker.expected`, and `docker.rootless` configured | One non-interactive SSH round-trip returns host CPU breakdown (`user`, `sys`, `iowait`, `steal`), RAM/swap, disk/inodes, volume sizes, systemd units, backup service state and journal tail, optional Restic snapshots, and all root and rootless containers (`RestartCount`, `OOMKilled`, `Health`, last healthcheck logs, image digest); missing expected containers are synthesized as `missing`, and `Config.Env` is never read. |
| S-379.3 | Collect S3-compatible bucket usage via AWS Signature V4 over `fetch` with a configured `quotaBytes`, `warnPct`, and `critPct` | Bucket check enumerates objects (or object versions when versioning is enabled or suspended) plus in-flight multipart uploads and parts, reports `usedBytes`, `objectCount`, `multipartUploads`, `quotaPct`, and threshold status, and computes a linear growth forecast (`mbPerDay`, `daysToQuota`) when sufficient historical samples exist. |
| S-379.4 | Probe configured HTTPS endpoints and simulate an SSH outage while S3 and HTTPS remain reachable | Each endpoint records HTTP status code, expected-status match, latency, and optional TLS expiry days without failing the HTTP check if TLS inspection fails; `sourceStatus` reports `ssh`, `s3`, and `https` separately so a failing SSH source does not hide healthy S3 or endpoint data. |
| S-379.5 | Run `kb ops status --json` and `kb ops diagnose --json` | Output is compact structured JSON containing `overall` (`ok`, `degraded`, or `critical`), `sourceStatus`, `freshnessSec`, and anomalies carrying `entityId`, `severity`, `summary`, `evidence`, and suggested `nextTools`. |
| S-379.6 | Run agent drill-down commands: `kb ops container list`, `kb ops container inspect`, `kb ops container logs`, `kb ops backup inspect`, `kb ops resources show`, `kb ops diff --since 24h`, and `kb ops history` | Each command returns structured details for root-cause analysis (restart deltas, exit code, `OOMKilled`, healthcheck output, volume/disk breakdown, image digest changes, timeline of events and metric jumps); unsafe container names are rejected, and secret patterns in logs are redacted. |
| S-379.7 | Run scheduled cron jobs `ops-fast-collect` and `ops-slow-collect` backed by `IDocumentDatabase` | Snapshots, bucket samples, and deduplicated incidents are persisted; records older than `retentionDays` are pruned; `notifier.notify` and `activity.publishEvent` fire only on incident open, severity escalation, or recovery. |
| S-379.8 | Open Studio pages (`Overview`, `Containers`, `Backups & S3`, `Endpoints & TLS`) backed by `/v1/plugins/ops/*` REST routes and subscribe to the `StudioAttention` module | REST routes return typed data for all four pages plus `POST /collect` and `GET /attention`; Studio pages render strictly from `@kb-labs/sdk/studio`; `Attention.subscribe` polls `/v1/plugins/ops/attention`, publishes a label only when active issues exist, and cleans up on unsubscribe. |
| S-379.9 | Collect a host with SSH ForceCommand enabled and a systemd-produced snapshot, then repeat with stale, partial, and invalid snapshot data | SSH sends no remote command; the reported collection time determines freshness. Snapshots older than five minutes, invalid timestamps or metrics, and named collection errors are visible in source status. Valid data remains available and ordinary SSH collection continues to work. The snapshot contains health status and exit codes without raw healthcheck text, journal lines or environment variables. Arbitrary log commands are refused. |

## Evidence

The restricted SSH flow has been verified with the local CLI against a Linux host. The plugin and server tests cover snapshot handling and publication. Unit and handler integration tests claim these steps for fast feedback; installed Journey and Playwright evidence are not yet recorded.
