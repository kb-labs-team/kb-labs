# @kb-labs/demo-gateway

Zero-dependency simulated KB Labs Gateway implementing the four `S-412` interactive demo scenarios over pure Node 24 built-ins (`node:http`, `node:crypto`, `node:url`).

## Features

- Per-session in-memory isolation via `kb_demo_sid` cookie (`HttpOnly; SameSite=Lax; Path=/`, `Secure` behind HTTPS).
- Bounded LRU session manager (`DEMO_MAX_SESSIONS`, `DEMO_SESSION_TTL_MS`).
- Canonical UX success envelopes (`{ ok: true, data }`) compatible with `decodeUxSuccessResult` and catalog error envelopes (`KB_AUTH_FORBIDDEN`, `KB_AUTH_REQUIRED`, `KB_RUNTIME_INPUT_INVALID`, `KB_RUNTIME_RESOURCE_NOT_FOUND`).
- Real SSE streams for studio registry updates (`/api/v1/events/registry`) and workflow run events (`/api/v1/projects/:id/workflow/runs/:runId/events`).
- Self-contained Shadow DOM overlay script served at `GET /demo/bar.js`.
- Strictly synthetic fixtures (`kbl_pat_demo_*`, `kbl_app_demo_*`, `demo@kblabs.dev`).

## Environment Variables

- `HOST` (default `127.0.0.1`)
- `PORT` (default `3005`)
- `DEMO_MAX_SESSIONS` (default `1000`)
- `DEMO_SESSION_TTL_MS` (default `1800000`)
- `DEMO_ANALYTICS_ORIGIN` (optional, default `/api/events`)

## Commands

```bash
pnpm --filter @kb-labs/demo-gateway type-check
pnpm --filter @kb-labs/demo-gateway build
pnpm --filter @kb-labs/demo-gateway test
pnpm --filter @kb-labs/demo-gateway start
```
