---
id: S-415
title: Studio — Dashboard First Win mission card and Cursor MCP deeplink
persona: solo-developer
area: onboarding
priority: P1
status: active
release: false
modes: [local, secured]
surfaces: [studio, api]
---

## User value

As a developer opening Studio for the first time after installing KB Labs, I see a calm, preset-aware 3-step starting mission with copyable prompts and direct navigation links, can dismiss and restore it persistently, and can open a one-click Cursor MCP install deeplink that references only `${KB_MCP_TOKEN}` rather than any minted secret.

## Prerequisites

- [ ] A KB Labs installation with Studio and Host running.
- [ ] For `S-415.1`, an optional `onboarding.json` file under `<platformRoot>/.kb/data/state/` or `${KB_DATA_DIR}/state/`.
- [ ] For `S-415.4`, `@kb-labs/agents` enabled with a built-in Gateway MCP endpoint.

## Steps

| # | Action | Expected |
|---|---|---|
| S-415.1 | Call `GET /api/v1/onboarding` with a valid `onboarding.json`, with extra secret fields, with malformed JSON, with a missing file, and with only `${KB_DATA_DIR}/state/onboarding.json` present | Returns HTTP 200 `{ ok: true, data }` with only the 4 allowlisted string fields (`schema`, `preset`, `title`, `installedAt`). Unexpected or secret fields are stripped. Missing, unreadable, invalid-schema, or malformed JSON files return HTTP 200 `{ ok: true, data: null }` and never 500. |
| S-415.2 | *(Retired 2026-12-30)* Former `FirstWinMissionCard` rendered above `ProjectOverviewStrip` | Retired by product decision: Dashboard no longer displays the always-on `FirstWinMissionCard` clutter. Future onboarding belongs in a dedicated first-run experience rather than occupying Dashboard vertical space. |
| S-415.3 | *(Retired 2026-12-30)* Former `FirstWinMissionCard` dismiss/restore persistence | Retired together with `S-415.2` when `FirstWinMissionCard` was removed from the Studio Dashboard. |
| S-415.4 | In Studio Agent settings → Connect external agent, select `Cursor` in both local (unauthenticated) and secured (auth-required) modes and inspect the install deeplink | Renders an **Open in Cursor** link using `cursor://anysphere.cursor-deeplink/mcp/install?name=kb-labs&config=<base64>`. The percent-decoded base64 JSON payload contains `{ url }` when auth is disabled, or `{ url, headers: { Authorization: "Bearer ${KB_MCP_TOKEN}" } }` when secured. No real minted token is ever embedded. Non-Cursor clients do not emit `deeplink`. |

## References

- [ADR-0050](../../adr/0050-product-cases-are-the-specification.md)
- [S-409](./S-409-human-first-product-onboarding-cli.md)
- [S-413](./S-413-external-mcp-connect-and-cli-backends.md)
