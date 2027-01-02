# @kb-labs/ops

Config-driven monitoring and incident triage for VPS hosts, root and rootless Docker containers, systemd units, S3-compatible Restic backup buckets, and HTTPS/TLS endpoints across Studio, CLI, and MCP.

## 1. What it solves

`@kb-labs/ops` polls VPS hosts over OpenSSH, checks S3 backup buckets via AWS SigV4, probes HTTPS/TLS endpoints, persists snapshots and incidents in `documentDatabase`, and exposes structured triage diagnostics to operators and AI agents. It runs in both `local` (Solo operator workstation inspecting remote VPS infrastructure) and `secured` (Team/Enterprise self-hosted control plane) modes.

## 2. Install & trust

`@kb-labs/ops` is an **Official Marketplace Add-on** (not pre-installed in the Core 4 Default Bundle). Install it in 1 click from **Studio -> Marketplace** or via CLI. `PermissionDiffGate` and Registry signature/integrity verification prompt for explicit approval of its declared `ssh`/`openssl` shell, `KB_OPS_*` environment, and outbound `fetch` permissions:

```bash
kb marketplace install @kb-labs/ops --approve-permissions
kb marketplace info @kb-labs/ops --json
```

Expected verification output:

```json
{
  "ok": true,
  "data": {
    "id": "@kb-labs/ops",
    "schema": "kb.plugin/3",
    "enabled": true
  }
}
```

## 3. Configuration

**No LLM or embeddings API keys required.** `@kb-labs/ops` uses zero AI provider keys; infrastructure hostnames, SSH key paths, and S3 backup credentials are referenced exclusively through `KB_OPS_*` environment variable names (`*Env` fields) under `plugins.ops` (`configSection: "ops"`) in `.kb/kb.config.jsonc`. Never write literal passwords, private keys, or S3 secrets into `kb.config.jsonc`:

```jsonc
{
  "plugins": {
    "ops": {
      "hosts": [
        {
          "id": "prod",
          "label": "Production VPS",
          "ssh": {
            "hostEnv": "KB_OPS_PROD_HOST",
            "userEnv": "KB_OPS_PROD_USER",
            "keyPathEnv": "KB_OPS_PROD_SSH_KEY",
            "port": 22,
            "connectTimeoutSec": 10,
            "forceCommand": false
          },
          "docker": {
            "discover": true,
            "expected": ["gateway", "registry"],
            "rootless": [{ "user": "site-user", "expected": ["portfolio"] }]
          },
          "systemd": ["nginx.service", "docker.service", "backup.timer"],
          "volumes": ["/var/lib/docker/volumes"],
          "backup": {
            "systemdService": "backup.service",
            "resticEnvFile": "/root/.config/backup/s3.env",
            "journalLines": 40
          },
          "thresholds": {
            "diskWarnPct": 80,
            "diskCritPct": 90,
            "memWarnPct": 85,
            "memCritPct": 95,
            "inodeWarnPct": 85,
            "backupMaxAgeHours": 26,
            "tlsWarnDays": 14,
            "tlsCritDays": 5
          }
        }
      ],
      "buckets": [
        {
          "id": "prod-backups",
          "label": "Offsite Backups",
          "endpoint": "https://s3.example.com",
          "region": "us-east-1",
          "bucket": "acme-prod-backups",
          "accessKeyIdEnv": "KB_OPS_S3_ACCESS_KEY_ID",
          "secretAccessKeyEnv": "KB_OPS_S3_SECRET_ACCESS_KEY",
          "quotaBytes": 10000000000,
          "warnPct": 70,
          "critPct": 85
        }
      ],
      "endpoints": [
        {
          "id": "api",
          "label": "Public Gateway",
          "url": "https://api.example.com/health",
          "expectedStatus": [200],
          "checkTls": true,
          "tlsWarnDays": 14
        }
      ],
      "schedule": {
        "fastCron": "*/5 * * * *",
        "slowCron": "*/30 * * * *",
        "retentionDays": 14
      }
    }
  }
}
```

### Environment variables (`KB_OPS_*`)

| Variable | Required | Purpose |
| :--- | :--- | :--- |
| `KB_OPS_PROD_HOST`, `KB_OPS_PROD_USER`, `KB_OPS_PROD_SSH_KEY` | When `hosts[]` uses `hostEnv`, `userEnv`, `keyPathEnv` | SSH target address, username, and path to an owner-only (`0600`) SSH private key |
| `KB_OPS_S3_ACCESS_KEY_ID`, `KB_OPS_S3_SECRET_ACCESS_KEY` | When `buckets[]` is configured | Read-only S3 credentials referenced by `accessKeyIdEnv` and `secretAccessKeyEnv` |

## 4. Commands, MCP tools & Studio pages

### CLI commands

Run immediate collections, triage active anomalies, or drill into containers, logs, backups, and 24-hour diffs:

```bash
# Compact triage summary and active anomalies with suggested nextTools
kb ops status --json
kb ops status --host prod --fresh --json
kb ops diagnose --json

# Trigger immediate fast (host + endpoints) or slow (+ S3 + Restic + prune) collection
kb ops run --mode fast --json
kb ops run --mode slow --json

# Inspect root and rootless Docker containers and fetch secret-redacted logs
kb ops container list --unhealthy-only --json
kb ops container inspect --host prod --name gateway --json
kb ops container logs --host prod --name gateway --tail 80 --grep error --json

# Inspect Restic backups, S3 bucket quota forecast, host resources, and historical diffs
kb ops backup inspect --bucket prod-backups --json
kb ops resources show --host prod --json
kb ops diff --since 24h --json
kb ops history --since 24h --entity container:prod:gateway --json
```

Expected verification output from `kb ops status --json`:

```json
{
  "ok": true,
  "data": {
    "overall": "healthy",
    "anomalies": []
  }
}
```

### Exposed MCP tools

The Gateway MCP server exposes all 10 triage and inspection commands (`kb-labs-ops__<command_path>`):

- Triage & collection: `kb-labs-ops__ops_status`, `kb-labs-ops__ops_diagnose`, `kb-labs-ops__ops_run`, `kb-labs-ops__ops_diff`, `kb-labs-ops__ops_history`
- Drill-down tools: `kb-labs-ops__ops_container_list`, `kb-labs-ops__ops_container_inspect`, `kb-labs-ops__ops_container_logs`, `kb-labs-ops__ops_backup_inspect`, `kb-labs-ops__ops_resources_show`

### Studio pages, crons, domain events & REST surface

| Surface | Route / Identifier | Purpose |
| :--- | :--- | :--- |
| Overview | `/p/ops/overview` | Status banner, host & S3 resource cards, trend charts, and active incidents (plus contextual sidebar Attention badge) |
| Containers | `/p/ops/containers` | Root and rootless container health, restarts, CPU/RAM, image digests, and redacted log drawer |
| Backups & S3 | `/p/ops/backups` | S3 bucket quota progress, linear days-to-quota forecast, Restic snapshots, and backup journal tail |
| Endpoints & TLS | `/p/ops/endpoints` | HTTPS probe status, latency, and TLS certificate expiry countdowns |
| Scheduled jobs | `ops-fast-collect` (`*/5 * * * *`), `ops-slow-collect` (`*/30 * * * *`) | Built-in background collection and retention pruning |
| Domain events | `ops.incident.opened`, `ops.incident.escalated`, `ops.incident.resolved`, `ops.check.passed` | Durable events for downstream workflow triggers (`kb workflow triggers`) |
| REST API | `/v1/plugins/ops/*` | `GET /overview`, `/containers`, `/containers/:name/logs`, `/backups`, `/endpoints`, `/history`, `/attention`; `POST /collect` |

## 5. Permissions & security

| Capability | Declared scope | Purpose |
| :--- | :--- | :--- |
| Filesystem & Env | `kbPlatformPreset` (`.kb/**` only); `KB_OPS_*`, `KB_*` | Zero arbitrary workspace reads/writes; resolves `*Env` references without plain secrets in config |
| Shell & Network | `ssh`, `openssl` (`maxConcurrent: 4`); `fetch: ["*"]` | OpenSSH host collectors, TLS expiry probes, HTTPS checks, and AWS SigV4 S3 usage requests |
| Platform & Quotas | `documentDatabase` (`snapshots`, `bucket_samples`, `incidents`, `event_outbox`), `events`, `notifier`, `activity`, `analytics`; `60s` timeout, `256 MB` RAM | Time-series snapshots, incident outbox, and Studio Attention alerts |

In `secured` mode, every route enforces `plugin:@kb-labs/ops:access` on the owning project (isolate production ops configs in a private project restricted to `project-admin` or SRE roles via `/projects/:projectId/access`). Container logs redact secret patterns before returning to Studio or MCP. For strict read-only SSH hardening, use a dedicated account with an `~/.ssh/authorized_keys` `ForceCommand` snapshot script (see [`deploy/README.md`](./deploy/README.md)) and set `"forceCommand": true`.

## 6. Troubleshooting

| Error code | Cause | Fix |
| :--- | :--- | :--- |
| `OPS_CONFIG_MISSING` / `OPS_CONFIG_INVALID` | `plugins.ops` is absent or fails schema validation in `.kb/kb.config.jsonc` | Add at least one valid entry under `plugins.ops` (`hosts`, `buckets`, or `endpoints`) and verify with `kb ops status --json` |
| `OPS_ENV_MISSING` | An environment variable referenced by `hostEnv`, `userEnv`, `keyPathEnv`, `accessKeyIdEnv`, or `secretAccessKeyEnv` is unset | Export the missing `KB_OPS_*` variable in the host environment and restart the runtime |
| `OPS_SSH_FAILED` | OpenSSH connection timed out or failed key authentication | Verify `chmod 600` on the SSH key file, confirm host key trust, and test with `kb ops status --host <id> --fresh --json` |
| `OPS_S3_FAILED` | S3 bucket usage probe failed authentication or endpoint resolution | Check `endpoint`, `region`, `bucket`, and `KB_OPS_S3_*` read permissions, then run `kb ops backup inspect --bucket <id> --json` |
| `OPS_DB_UNAVAILABLE` | Required `documentDatabase` platform slot is not bound or unreachable | Check platform health with `kb-create status` and verify `documentDatabase` binding via `kb marketplace slots --json` |
| `409 KB_MARKETPLACE_PERMISSION_APPROVAL_REQUIRED` | Install or update requests `ssh`, `openssl`, `KB_OPS_*`, and `fetch` permissions | Review the permission diff and run `kb marketplace install @kb-labs/ops --approve-permissions` |

Full deployment and ops guide: [Cloud & VPS Deployment](https://docs.kblabs.ru/en/deploy/cloud-and-vps) · [KB Labs Docs](https://docs.kblabs.ru)
