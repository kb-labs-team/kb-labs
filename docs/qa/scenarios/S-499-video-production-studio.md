---
id: S-499
title: Video production studio — declarative release reels, 4D visual pinning, MCP stage surface, and multi-format MP4 exports
persona: plugin-developer
area: video
priority: P1
status: active
release: false
modes: [local, secured]
surfaces: [cli, api, studio, agent]
---

## User value

As a developer, product owner, or coding agent preparing release videos in KB Labs, I can create and iterate on multi-format (`16:9`, `9:16`, `1:1`) declarative video projects through conversational agent tools, preview changes at 60 fps with zero render wait inside an Agent Chat / Right Inspector MCP widget and `/p/video` Review Theatre, pin exact frame regions (`@video-pin`) with automatic scene-layer hit-testing, catch layout/pacing defects automatically before export, and render segment-cached `MP4` + `.srt` deliverables via the standalone `agent-reel` engine across `local` and `secured` deployments.

## Mode matrix

| Mode | Status | Notes |
| --- | --- | --- |
| `local` | supported | Stores authoritative project-scoped reel state, revisions, pins, and export records in platform `IDocumentDatabase` (`video_reels`, `video_revisions`, `video_exports`), runs autonomous 60 fps Canvas2D Live Preview and `inspectFrames` directly in `@kb-labs/video`, allows `realpath`-validated image/audio imports from workspace and `~/.agent-desk` (blocking `.env*`, `*.key`, `.git/**`, `.kb/v2/**`), and delegates segment-cached `H.264` + `AAC` `MP4` rendering and HTTP `206 Range` media streaming to local `agent-reel` daemon (`http://127.0.0.1:47822`). |
| `secured` | supported | Enforces Tier-1 `plugin:@kb-labs/video:access` for reads, Tier-2 `plugin:@kb-labs/video:write` (`developer`+) for mutations/pins/renders, and Tier-2 `plugin:@kb-labs/video:manage` (`project-admin`+) for reel deletion and engine settings (`ADR-0065`); isolates all records by server-derived `(tenantId, projectId)`; disables local host path imports fail-closed (`403 KB_AUTH_FORBIDDEN`); and delivers exported `MP4` bytes over Gateway-authenticated `384 KB` chunks when the engine media port is not directly browser-reachable. |

## Prerequisites

- [x] Plugin `@kb-labs/video` built and registered in the workspace with `documentDatabase` and `cache` platform services.
- [x] Optional running `agent-reel` daemon (`127.0.0.1:47822` with `ffmpeg`) for physical `H.264` + `AAC` `MP4` encoding (degraded offline fallback tested explicitly).

## Steps

| # | Action | Expected |
|---|---|---|
| S-499.1 | Create, list, and inspect a release reel via `kb video project create --id release-1-0-teaser --title "KB Labs 1.0" --brief "1-Click MCP Connect" --json`, `kb video project list --json`, `kb video project get --id release-1-0-teaser --json`, and `POST/GET /v1/plugins/video/reels`. Also attempt to submit raw HTML/script payloads or invalid scene templates. | Creates a `kb.video-project/1` document at `revision: 1` with starter declarative scenes (`title-hook`, `browser-spotlight`, `terminal-typing`, `outro-cta`), relative cascaded timeline, procedural BGM config, and `.srt` cues persisted in project-scoped `documentDatabase`. Arbitrary raw HTML/unknown templates are rejected with `400 KB_RUNTIME_INPUT_INVALID`. |
| S-499.2 | Update script beats via `kb video script update` / `POST /v1/plugins/video/reels/:id/script`, patch scenes via `kb video storyboard patch` / `POST .../storyboard` (including stale `expectedRevision`), configure BGM/ducking via `kb video audio set` / `POST .../audio`, run `kb video frames lint` / `GET .../lint`, and roll back via `kb video revision rollback` / `POST .../rollback`. | Updating Scene 2 script or duration increments `revision`, preserves immutable prior revisions, cascades Scene 3..N timestamps and phrase-chunked `.srt` cues automatically, rejects stale `expectedRevision` with `409 VIDEO_REVISION_CONFLICT`, catches `FOCAL_COLLISION`, `TEXT_OVERFLOW`, `SAFE_ZONE_VIOLATION`, `PACE_TOO_FAST`, and `MISSING_ASSET` in `inspectFrames`, and restores prior revision state cleanly on rollback. |
| S-499.3 | Invoke `kb video preview open --id release-1-0-teaser --scene s2-spotlight --json` (and mutating video MCP tools) through `services/mcp`. | Tool execution succeeds and emits a valid `_meta.kbSurface` descriptor (`schema: "kb.studio-surface/1"`, `provider: "plugin"`, `ownerId: "@kb-labs/video"`, `surfaceId: "video-player"`, deterministic `instanceId: "video-reel:release-1-0-teaser"`, `propsVersion: 1`, flat `props` `< 1 KB` / `depth <= 3`, `fallback.destination: "/p/video?reel=release-1-0-teaser"`) accepted by `tool-router.ts` and `validateToolSurfaceDescriptor`. |
| S-499.4 | Create and inspect a 4D Visual Pin (`POST /v1/plugins/video/reels/:id/pins`, `GET .../pins/:pinId`, `kb video pin inspect`) on `16:9` and `9:16`, and inside mounted Studio `VideoPlayerSurface` drag a frame selection box, scrub the attached storyboard filmstrip/ruler, toggle `Rev #N / Before`, expand `Studio view`, click `Pin to chat`, and click `Open in Inspector`. | Inline chat renders a right-sized NLE monitor deck with an interactive timecode scrubber and visual storyboard filmstrip; hit-testing renders a 4-corner target reticle identifying the foreground scene layer (`s2-spotlight:callout`) and formats `@video-pin(...)`. Clicking `Studio view` opens a 2-zone NLE workbench modal with synchronized multi-track timeline (`V1` Storyboard, `CC` Subtitles, `A1` Audio waveform). Clicking `Pin to chat` invokes `bridge.insertDraft(...)` appending cleanly to any existing unsent composer draft without auto-sending (`S-495.8`). Clicking `Open in Inspector` invokes `bridge.openInspector(...)` docking the synced player + Scenes/Script/Exports inspector tab. |
| S-499.5 | Attach a valid PNG screenshot with AgentDesk `focusRect` via `kb video assets import` / `POST /v1/plugins/video/reels/:id/assets` (base64 and, in `local` mode, a valid workspace file path); then attempt to import `.env`, `.git/config`, a path outside allowed roots, non-media text bytes, and any `localFilePath` in `secured` mode. | Magic-byte verified PNG/JPEG/WebP/WAV/MP3 assets are stored with `sha256` and `focusRect`. Non-media bytes fail with `400 KB_RUNTIME_INPUT_INVALID`, sensitive/outside paths in `local` mode fail closed with `403 KB_AUTH_FORBIDDEN`, and all `localFilePath` imports in `secured` mode fail closed with `403 KB_AUTH_FORBIDDEN`. |
| S-499.6 | Trigger `MP4` export (`POST /v1/plugins/video/reels/:id/exports`, `kb video render start`) both with `agent-reel` daemon online (`16:9` and after a single-scene patch) and with `agent-reel` daemon offline; fetch export metadata and chunk stream (`GET .../exports/:exportId/chunk`). | When `agent-reel` is online, async export produces a valid `H.264` + `AAC` `.mp4` and `.srt`, reuses unchanged scenes from the content-addressed segment cache (`cachedSegments >= 1` on single-scene edit), serves HTTP `206 Partial Content` on signed media URLs, and streams `384 KB` authenticated chunks via Gateway. When `agent-reel` is offline, Live Preview, storyboard edits, pins, `.srt`, and frame linting remain fully functional while export returns an actionable `503 VIDEO_ENGINE_UNAVAILABLE` envelope. |
| S-499.7 | Exercise `@kb-labs/video` REST and MCP endpoints in `secured` mode across unauthenticated requests, cross-project callers, `viewer` (`plugin:@kb-labs/video:access` only), `developer` (`+ write`), and `project-admin` (`+ manage`). | Unauthenticated calls return `401`; cross-project/cross-tenant reel IDs return `404` with zero data leakage; `viewer` can read reels, play Live Preview, and download exports/SRT in read-only UI while all mutations (`create`, `script`, `storyboard`, `assets`, `pins`, `exports`, `delete`) fail closed with `403 KB_AUTH_FORBIDDEN`; `developer` can create, edit, pin, and export; only `project-admin`+ can delete reels (`DELETE /reels/:id`) or modify project plugin settings. |
| S-499.8 | Open `/p/video`, `/p/video?reel=release-1-0-teaser`, `/p/video?view=settings`, and `VideoPlayerSurface` across Desktop (`1440×900`), Tablet (`834×1024`), and Mobile (`390×844`) in Light & Dark themes and `en` & `ru` locales across all 6 UI states (`populated`, `loading`, `empty`, `partial failure`, `unconfigured`, `error`). | Passes `kb-devkit check --only studio-standards` and `no-shadow-ui-primitives` with zero violations; auto-collapses the secondary sidebar; uses `useShellBack` on sub-views; enforces max 1 solid inverse primary CTA per active decision region; renders `<UISkeleton>` while loading (never empty-flash or block `<UISpin>`); uses a single inset grouped list and `>= 44px` touch targets on mobile; and renders native EN/RU transcreation with 3-form Russian pluralization (`1 сцена` / `2 сцены` / `5 сцен`). |

## References

- [ADR-0049](../../adr/0049-unified-error-envelope-and-catalog.md)
- [ADR-0050](../../adr/0050-product-cases-are-the-specification.md)
- [ADR-0062](../../adr/0062-studio-and-plugin-internationalization.md)
- [ADR-0063](../../adr/0063-pluggable-auth-adapters-and-project-rbac.md)
- [ADR-0065](../../adr/0065-execution-scoped-plugin-settings-and-user-preferences.md)
- [ADR-0075](../../adr/0075-agent-ecosystem-surfaces-and-harness-onboarding.md)
- [S-495](./S-495-studio-tool-ui-output-and-surface-slots.md)
