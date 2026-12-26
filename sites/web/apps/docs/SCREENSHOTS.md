# Studio Screenshots Inventory (`<StudioScreen>`)

Every `<StudioScreen id="..." />` placeholder in `content/{en,ru}/` renders a clean dark/light-adaptive wireframe mock until real PNG captures are dropped into `sites/web/apps/docs/public/images/studio/`.

Once captured from a clean, seeded demo stand (never from a private instance with real secrets or customer data), pass `src="/images/studio/<id>-dark.png"` and `lightSrc="/images/studio/<id>-light.png"` on the corresponding `<StudioScreen>` tag.

| ID | Studio Route | Used In | Mode / Seed Data | Target Files |
| --- | --- | --- | --- | --- |
| `studio-dashboard` | `/` | `use/quick-start.mdx` | `local`, healthy Gateway, 1 sample registered repo | `public/images/studio/studio-dashboard-{dark,light}.png` |
| `platform-mcp` | `/admin/platform/mcp` | `use/plugins-and-mcp.mdx` | `local`, `Connect external agent` or `MCP servers` with 2–3 sample servers | `public/images/studio/platform-mcp-{dark,light}.png` |
| `studio-agent-activity` | `/activity` | `use/studio-agent.mdx` | `local`, sample project chat + 1 pending Activity Center confirmation | `public/images/studio/studio-agent-activity-{dark,light}.png` |
| `workflows-runs` | `/workflows` | `use/workflows-and-releases.mdx` | `local`, `@kb-labs/release` templates + 2–3 completed/paused runs | `public/images/studio/workflows-runs-{dark,light}.png` |
| `admin-nodes` | `/admin/platform/nodes` | `deploy/node-fleet.mdx` | `secured`, 2 mock `kb-host-agent` nodes (`online`, `draining`) with hardware passport | `public/images/studio/admin-nodes-{dark,light}.png` |
| `admin-users` | `/admin/users` | `deploy/team-access.mdx` | `secured`, 4–5 synthetic team users with varied roles (`owner`, `org-admin`, `developer`, `viewer`) | `public/images/studio/admin-users-{dark,light}.png` |
| `project-access` | `/projects/:projectId/access` | `deploy/team-access.mdx` | `secured`, 1 project switched to `Private` / `Explicit` with 2 members | `public/images/studio/project-access-{dark,light}.png` |
| `admin-adapters` | `/admin/platform/adapters` | `deploy/storage-and-adapters.mdx` | `local` or writable VPS host, side drawer open on `Cache` or `File Storage` | `public/images/studio/admin-adapters-{dark,light}.png` |

## Automatic optimization pipeline

Drop PNG/JPG captures straight into `sites/web/apps/docs/public/images/studio/` and run `pnpm docs:images` (or `pnpm build`, which invokes it automatically):

1. `scripts/optimize-images.mjs` converts every `.png`/`.jpg`/`.jpeg` into a sibling `.webp` (max width `2400px`, quality `82`, skipped when already up-to-date).
2. Exact image dimensions and a blurred WebP LQIP `blurDataURL` are written to `generated/media-manifest.json`.
3. `<StudioScreen>` and standard Markdown `![alt](/images/...)` images render via `next/image` with automatic **AVIF/WebP negotiation**, responsive mobile `srcSet` (`384`–`1920px`), `loading="lazy"`, and a smooth blur-up transition.

## Capture guidelines

- Viewport: **`1440×900`**, `deviceScaleFactor: 2` (Retina crispness), PNG format.
- Capture both **Dark** and **Light** themes using the same synthetic dataset.
- Keep zero real API keys, tokens, emails, hostnames, or customer project names visible.
