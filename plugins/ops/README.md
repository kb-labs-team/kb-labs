# @kb-labs/ops

> Config-driven monitoring for VPS hosts, Docker containers (root and rootless), S3-compatible backup buckets, and HTTPS/TLS endpoints — designed for both humans (Studio UI v2) and AI agents (CLI / auto-MCP).

## Zero-hardcode configuration

Declare targets in the `plugins.ops` section of `.kb/kb.config.jsonc` and supply secrets or host addresses via environment variables referenced with `*Env`:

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
        "volumes": ["/var/lib/docker/volumes", "/var/www/releases"],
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
        "endpoint": "https://s3.example.test",
        "region": "us-east-1",
        "bucket": "example-backup-bucket",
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
        "url": "https://api.example.test/health",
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

Do not put literal passwords, private keys, or S3 secrets in `kb.config.jsonc`. For one-off queries, override SSH settings via CLI flags (`--host`, `--ssh-host`, `--ssh-user`, `--ssh-key`, `--ssh-port`).

### Optional read-only SSH hardening

For production hosts, prefer a dedicated SSH user with a restricted `ForceCommand` in `~/.ssh/authorized_keys` that runs only a read-only JSON collector script, and set `"forceCommand": true` on the host entry.

## Surfaces

### CLI / auto-MCP (agent triage & root-cause drill-down)

| Command | Purpose |
|---|---|
| `kb ops status --json` | Compact triage summary (`overall`, `sourceStatus`, `freshnessSec`, anomalies) |
| `kb ops diagnose --json` | Active anomalies with `entityId`, `evidence`, and suggested `nextTools` |
| `kb ops run --mode fast\|slow` | Run an immediate collection cycle |
| `kb ops container list` | List all discovered and expected containers (root and rootless) |
| `kb ops container inspect --name <name>` | Exit code, `OOMKilled`, restarts, last 5 healthcheck logs, image digest, 24h baseline |
| `kb ops container logs --name <name> [--tail] [--since] [--grep]` | Filtered, secret-redacted container logs |
| `kb ops backup inspect` | Backup service status, journal tail, Restic snapshots, S3 usage & quota forecast |
| `kb ops resources show` | Disk/inodes, `docker system df`, volumes, top processes, CPU `iowait`/`steal`, systemd |
| `kb ops diff --since 24h` | Image digest changes, restart deltas, volume and bucket growth |
| `kb ops history --since 24h [--entity]` | Chronological snapshots, S3 samples, and incidents |

### REST API (`/v1/plugins/ops`)

- `GET /overview`, `GET /containers`, `GET /containers/:name/logs`, `GET /backups`, `GET /endpoints`, `GET /history`, `GET /attention`, `POST /collect`.

### Studio UI v2

- **Overview** — status banner, resource cards, host & S3 trend charts, active incidents.
- **Containers** — health/restarts/CPU/RAM/digest table and interactive logs drawer.
- **Backups & S3** — quota progress bar, linear days-to-quota forecast, Restic snapshots, journal tail.
- **Endpoints & TLS** — HTTP status, latency, and TLS certificate expiry badges.
- **Contextual panel & Attention** — active incident badge in Studio navigation without opening the full page.

## Verification

```bash
pnpm --filter @kb-labs/ops run type-check
pnpm --filter @kb-labs/ops test
pnpm --filter @kb-labs/ops run build
```

## Requirements

- `documentDatabase` platform adapter (`snapshots`, `bucket_samples`, `incidents` collections).
- Shell allow-list: `ssh`, `openssl` (uses OpenSSH directly; does not require raw TCP socket proxy).
- Network `fetch` for HTTPS endpoint probes and AWS SigV4 S3 requests.

### Restricted SSH monitoring

See [the systemd snapshot guide](deploy/README.md) for a dedicated read-only account, metrics coverage, verification and recovery. With this profile, fresh requests read the latest snapshot. Arbitrary container logs are unavailable.
