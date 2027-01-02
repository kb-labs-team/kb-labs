---
id: S-506
title: Lazy @kb-labs/sdk/studio-code subpath, UIFileViewer, and upgraded UIDiffViewer
persona: developer
area: studio
priority: P1
status: active
release: true
modes: [local, secured]
surfaces: [studio, ui-kit, sdk]
---

## Goal

Plugins and Studio views can display syntax-highlighted source files, Markdown previews, images, and real unified/split git diffs through a lazy, Tauri-CSP-safe `@kb-labs/sdk/studio-code` subpath without bloating the initial Studio bundle or introducing WASM/Web Workers.

## Prerequisites

- [ ] `@kb-labs/studio-ui-kit` exposes `./code` and `./dist/code.css` using `@shikijs/core`, `@shikijs/engine-javascript`, `@shikijs/langs`, and `@shikijs/themes` (zero `@shikijs/engine-oniguruma`, zero WASM, zero Web Workers).
- [ ] `@kb-labs/studio-sdk/code` and `@kb-labs/sdk/studio-code` re-export `@kb-labs/studio-ui-kit/code`.
- [ ] `@kb-labs/studio-plugin-tools` shares `@kb-labs/studio-ui-kit/code` as a singleton; Studio Host configures `eager: false` and imports `@kb-labs/studio-ui-kit/dist/code.css`.

## Steps

| # | Action | Expected |
|---|---|---|
| S-506.1 | Build `@kb-labs/studio-ui-kit`, `@kb-labs/studio-sdk`, `@kb-labs/sdk`, and production `@kb-labs/studio-app` | `dist/code.js` and `dist/code.css` are emitted; `studio/ui-kit/dist/index.js` and `studio/app/dist/main.*.js` contain zero `@shikijs/` references; zero `.wasm` assets exist in `dist/`; zero `new Worker` or `@shikijs/engine-oniguruma` references exist in `src/code/`. |
| S-506.2 | Render `UIFileViewer` with TypeScript code, `highlightLines`, Markdown content, image data URL, truncation banner, and line click/inline slot callbacks | Plain numbered lines appear immediately on frame 0 and upgrade to Shiki JS-engine syntax-highlighted tokens via ~250-line time-slicing without blocking; `highlightLines` marks the target range and scrolls into view; Markdown defaults to sanitized `Preview` (or `Source` when `highlightLines` is set) with `Preview / Source` toggle; image mode previews the asset; Wrap, Search, and Copy controls work; `onLineClick` and `renderInlineSlot` receive 1-based line numbers. |
| S-506.3 | Render `UIDiffViewer` (both core `@kb-labs/studio-ui-kit` and Shiki-wired `@kb-labs/sdk/studio-code`) with multi-hunk unified git diff, binary diff, and empty diff | Real `@@` hunk headers and accurate `old`/`new` tabular gutters render; `Unified` / `Split` toggle aligns adjacent remove/add lines side-by-side with intra-line change emphasis; binary and empty diffs show calm states; `onLineAction` and `renderInlineSlot` receive structured `DiffLineTarget` metadata; long lines scroll strictly inside the viewer container with `0px` horizontal page bleed. |
| S-506.4 | Focus inside `UIFileViewer` or `UIDiffViewer` and press `Mod+F`, type a query, press `Enter` / `Shift+Enter`, then `Escape`; also press `Mod+F` while focus is outside the viewer | In-viewer find bar opens when focused inside, shows match count (`active / total`), highlights matching text, cycles matches on `Enter` / `Shift+Enter`, and closes on `Escape`. Outside focus does not hijack browser/page search. |
| S-506.5 | Toggle Dark/Light theme and load an unknown file extension or a file exceeding 5,000 lines / 300 KB | Syntax palette switches cleanly between `github-dark-default` and `github-light-default`; unknown languages and oversized files stay responsive as plain numbered text without throwing or freezing the main thread. |
