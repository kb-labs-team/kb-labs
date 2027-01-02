# @kb-labs/video

Agents-first declarative video production, 4D visual frame pinning (`@video-pin`), Studio Agent Chat & Right Inspector MCP surface (`kb.studio-surface/1`), and multi-format (`16:9`, `9:16`, `1:1`) `MP4` + `.srt` export integration with the standalone `agent-reel` rendering daemon.

## Architecture

- **Authoritative state:** Project-scoped reels, immutable revision history, 4D pins, and export records persisted in platform `IDocumentDatabase` (`video_reels`, `video_revisions`, `video_exports`).
- **Declarative schema (`kb.video-project/1`):** 7 composable, HTML-free templates (`title-hook`, `browser-spotlight`, `terminal-typing`, `code-diff`, `feature-bento`, `outro-cta`, `composed-primitives`).
- **Autonomous Studio preview:** 60 fps Canvas2D live stage, NLE multi-track timeline (`TC` ruler, `V1` storyboard filmstrip with live thumbnails, `CC` subtitles, `A1` procedural BGM waveform), Frame.io-grade 4D pin reticle, and proactive `inspectFrames` layout/pacing linter — all work without `agent-reel` running.
- **MP4 encoding (`agent-reel`):** Optional local/container daemon (`http://127.0.0.1:47822`, configurable via allowlisted `engineUrl` in Video settings) providing segment-cached H.264 + AAC exports streamed via authenticated 384 KB Gateway chunks.

## Studio Surfaces

- **`/p/video`** — Project catalog with canonical `UIStatusMark` + `UIMetricBand` summary, poster thumbnails, exports, templates, Review Theatre (`?reel=<id>`), and project/user settings (`?view=settings`).
- **`VideoPlayerSurface`** (`kb.studio-surface/1`) — Inline compact NLE mini-player in Agent Chat, expandable 2-zone Studio Workbench modal, and synced Right Inspector tab.

## CLI & MCP Commands

All 12 commands use kebab-case manifest flags (`--beats-json`, `--scene-json`, `--expected-revision`, etc.) and emit bounded `_meta.kbSurface` descriptors on preview/mutating operations:

- `kb video project create` / `list` / `get`
- `kb video script update`
- `kb video storyboard patch`
- `kb video audio set`
- `kb video assets import`
- `kb video frames lint`
- `kb video pin inspect`
- `kb video preview open`
- `kb video revision rollback`
- `kb video render start`

## Verification

```bash
pnpm --filter @kb-labs/video run build
pnpm --filter @kb-labs/video run lint
pnpm --filter @kb-labs/video run type-check
pnpm --filter @kb-labs/video run test
pnpm --filter @kb-labs/video run test:cli
```

## Backlog

- [6-Act Interactive Launch Video Brief](./docs/launch-video-6-act-backlog.md)
