# Positioning & Voice

KB Labs speaks like a solo founder and systems engineer talking to peers. Short claims, real artifacts next to them, explicit limits.

## Four concrete pillars

1. **Runs on your machine or your VPS.**
   Starts locally with SQLite and filesystem defaults. Zero cloud dependency, zero card, Apache-2.0 source (verify actual license files before publishing claims). Predictable cost: laptop is \$0, a 4 vCPU / 8 GB VPS is flat monthly billing.
2. **One gateway for the whole stack.**
   An admin creates a Platform App (`APP_ID` + `kbl_app_*` token). Services send LLM, embeddings, vector search, file storage, cache, database, logs, and analytics through one endpoint. Swapping a provider changes one config line; service code stays untouched.
3. **Scoped permissions instead of blind trust.**
   Every plugin declares exact env, network, shell, filesystem, and quota permissions in `kb.plugin/3`. Human RBAC caps what a user can do. Personal tokens for agents (`kbl_pat_*`) grant at most the owner's rights, often limited to specific plugins. Containers stay available as optional defense-in-depth for untrusted third-party code.
4. **A workspace that grows its own plugins.**
   Ships with official plugins (`agents`, `mind`, `review`, `commit`, `release` in Release 1; verify current `platform-release.jsonc` before listing counts). Connect Claude Code, Cursor, or Codex over one auto-MCP endpoint (catalogs over 32 tools switch to bounded search and call). Ask your agent to build a new plugin, review its declared permissions, approve it, and share it with teammates.

## Role entry angles

Keep the first screen focused on developers, and use separate short examples or subpages for other roles.

| Role | Concrete pain | First 2-minute scene | Status label |
| --- | --- | --- | --- |
| **Developer** | 8 disconnected MCP servers, raw `.env` tokens, agents editing active `main`. | Run `kb-create`, connect Cursor or Claude Code over one MCP URL, run an agent in an isolated git worktree with Ask approvals. | `Release 1` |
| **PM / Founder** | Manual weekly sprint summaries and fear of giving bots broad tracker tokens. | Read-only scoped plugin shows sprint stats in Studio and sends a scheduled digest. | `Plugin kit` (`clickup` exists; Jira digest is a custom plugin) |
| **Designer** | Raw Figma JSON dumps blow up context and miss design tokens. | Plugin pulls compact layout/token metadata into Studio; worktree agent updates the component and shows a diff. | `Plugin kit` |
| **CTO / Team Lead** | No visibility into which agent holds which keys, which vendor is wired where, or what tasks cost. | Shared server with `APP_ID` apps, scoped `kbl_pat_*` tokens, audit trail, per-task usage, 1-line provider swap. | `Release 1` local/VPS; SSO/elastic compute marked `Cloud / Planned` |

## Comparison etiquette

When comparing KB Labs with hosted platforms (Vercel, cloud sandboxes) or other tools (Claude Code, Cursor, OpenHands, n8n):

- Name what the other tool is built for in one plain sentence.
- Name the exact architectural difference in the next sentence (for example: hosted cloud vs. self-hosted; LLM-only gateway vs. full-stack capability gateway; container isolation vs. plugin capability manifests + scoped PATs).
- Include a brief *"When you don't need KB Labs"* note on landing pages and READMEs.
- Never use words like `dumb`, `broken`, `trap`, `killer`, or `replaces everything`.
