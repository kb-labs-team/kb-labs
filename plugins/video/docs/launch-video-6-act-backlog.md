# Backlog: 6-Act Interactive Launch Video Player (`<StudioMockup />` + Auto `<video>`)

Interactive 72-second flagship launch video reel for KB Labs, built with live monochrome Studio V2 scenes (`<StudioMockup />`) and seamless auto-switch to the rendered `<video>` file once exported via `agent-reel`.

## Player Chrome & UX Contract

- **16:9 stage** with zero chrome overlays colliding with the bottom subtitle safe zone.
- **Instrument strip directly below the stage:**
  - 6 clickable story chapters (scrubs directly to act start)
  - Audio toggle (BGM + auto-ducking)
  - Subtitles toggle (`CC`)
  - **Theatre Mode (`94vw`)** expand button
- **Auto-upgrade to `<video>`:** renders live monochrome `<StudioMockup />` scenes immediately while no file exists; automatically swaps to the encoded H.264 MP4 `<video>` deliverable when available.

## 6-Act Storyboard (01:12 total · 12s per act)

| Timestamp | Act | Visual & Interactive Beat |
| --- | --- | --- |
| `00:00` | **1-Min Setup & MCP** | `kb-create`, instant detection of Claude Code / Codex (**0 API keys**), and 1-click MCP slot connection. |
| `00:12` | **Developer** | `Connect plugin` card in Agent Chat → live architecture, hotspots, and **Net Diff** widget inside an isolated worktree with interactive filters. |
| `00:24` | **Product Manager** | Live **Release Readiness & Blockers** widget right inside the agent thread: release progress, task blockers, report preview, and confirmation button. |
| `00:36` | **Designer** | **Figma MCP** integration → live design-token & mockup parity widget compared against **Studio UI Kit** components directly in chat. |
| `00:48` | **CTO** | Prompt *«покажи динамику задач и расходы на AI по компании»* → live analytics widget (`@kb-labs/analytics` + Quotas) with sparklines by projects, runners, and budget ceilings. |
| `01:00` | **Built with KB Labs** | Meta-finale: Studio chat hosting the custom `@kb-labs/video` (`reel-studio`) widget with scene tracks, subtitles, and the render button producing this very video. |

## Related References

- Product scenario: [S-499-video-production-studio.md](../../../docs/qa/scenarios/S-499-video-production-studio.md)
- Video plugin: [README.md](../README.md)
