# @kb-labs/finops

> Track recurring infrastructure renewals, payment history, and GitHub Actions cost hotspots — across Studio UI v2, REST API, and CLI/MCP.

Keep personal VPS costs, renewal dates, and token variable names in the gitignored `.kb/kb.config.local.jsonc` layer rather than committing them to shared repositories.

```jsonc
{
  "plugins": {
    "finops": {
      "baseCurrency": "USD",
      "budget": { "monthlyLimit": 150, "warnPct": 85 },
      "items": [
        {
          "id": "prod-vps",
          "name": "Production VPS",
          "provider": "Hetzner",
          "category": "infra",
          "amount": 18.5,
          "currency": "EUR",
          "cycle": "monthly",
          "nextDueDate": "2027-01-05",
          "autoRenew": true,
          "billingUrl": "https://console.hetzner.cloud",
          "paymentHint": "Card *1234",
          "remindDays": [14, 7, 3, 1]
        }
      ],
      "githubActions": [
        {
          "id": "kb-labs",
          "label": "kb-labs",
          "repo": "kb-labs-team/kb-labs",
          "tokenEnv": "KB_FINOPS_GITHUB_TOKEN",
          "windowDays": 7,
          "maxRunsPerRepo": 40
        }
      ]
    }
  }
}
```

## CLI Commands

| Command | Purpose |
|---|---|
| `kb finops status --json` | Compact triage summary of burn rate, upcoming renewals, CI minutes, and anomalies |
| `kb finops due list --json` | List upcoming/overdue renewals sorted by due date |
| `kb finops paid add --id <id> --json` | Record a payment and advance effective `nextDueDate` in local DB |
| `kb finops ci show --json` | Show GitHub Actions billable minutes, failure waste, macOS 10x share, cache usage, and hotspots |
| `kb finops anomalies list --json` | List active cost/renewal anomalies with evidence and suggested next tools |
| `kb finops update --json` | Collect fresh GitHub Actions snapshots and recompute anomalies |

## REST API (`/v1/plugins/finops`)

- `GET /overview`, `GET /renewals`, `POST /renewals/paid`, `GET /ci`, `GET /anomalies`, `GET /attention`, `POST /sync`.
