---
id: S-484
title: Agents — Studio workspace redesign, Right Inspector and settings craft
persona: solo-developer
area: agents
priority: P1
status: active
release: true
modes: [local, secured]
surfaces: [studio]
---

## User value

As a developer I can navigate a calm, responsive Agents workspace with a structured `Sessions Hub`, non-blocking `Right Inspector`, clean composer controls, 1-click error recovery, conflict-free keyboard shortcuts, and searchable project settings across desktop, tablet and mobile viewports.

## Prerequisites

- [ ] A registered project with `@kb-labs/agents` enabled.
- [ ] Seeded chats spanning Today, Yesterday and Earlier, including unread, completed, running, interrupted, failed and waiting-approval sessions.
- [ ] 15+ mixed checkout and platform skills for the settings tab check.

## Steps

| # | Action | Expected |
|---|---|---|
| S-484.1 | Open `/p/agent` with 20+ chats across Today, Yesterday and Earlier, including unread, completed, running, interrupted, failed and waiting-approval sessions. Resize to mobile (`390×844`) and open the chat drawer. | Sessions group into `Needs attention` (only `waitingApproval`, `failed`, `interrupted` — never passive `running`), `Pinned`, and date groups (`Today`, `Yesterday`, `Earlier`). Completed rows show no idle grey dot. Unread rows use a bold title and `6px` dot (`sr-only` text, never clipping titles to a narrow fragment). Row action button `⋮` appears on hover/focus/coarse pointer. Loading renders `UISkeleton`. On mobile, the footer (`Archived chats`, `Agent settings`) remains sticky and reachable with safe-area padding. |
| S-484.2 | Open a named chat with history, tool calls, a plan and file changes. Open `Changes`, `Plan`, `Runs` and `Context` views across Desktop (`1440×900`), narrow Desktop (`1180px`), Tablet (`834px`) and Mobile (`390×844`). Reload the page with the inspector URL parameter set. | `Right Inspector` replaces blocking modals (`PlanReview`, `RunActivity`, `ContextInspector`). At `>= 1280px` it docks as a split pane beside the transcript; on narrow Desktop and Tablet it opens as an `L3` overlay drawer; on Mobile it opens as a bottom sheet with grab handle. Tab selection syncs to `?inspector=...` and restores cleanly on reload and browser back/forward. |
| S-484.3 | Inspect a new chat and an active chat with tool calls and popovers in Light and Dark themes on Desktop (`1440×900`) and Mobile (`390×844`). | `Plan` and `Access` are independent controls (exiting `Plan` restores the prior access mode). Empty chat shows real Git branch, `worktree` option, quiet context chip (`AGENTS.md · skills · MCP`) and a quiet `Connect external agent` link outside the composer bar (`S-413.2`). Typing `/` hides `/compact`, `/context` and `/branch` in an empty chat. Opening one popover closes any other (`activePopover` mutex). Modals and popovers use opaque `L3` surfaces. Collapsed `ToolGroup` renders as one truncated line on mobile with unified `formatDuration` and `tabular-nums`. Context ring uses a high-contrast track with desktop `%`. Header, transcript, skeleton, status bar and composer share one `840px` rail with `20px` padding. Mobile textarea uses `16px` font, touch targets are `>= 44px`, and desktop `"Enter"` copy is hidden on touch. |
| S-484.4 | Open `/p/agent` with no configured LLM provider or connected CLI harness. Then trigger a failed assistant turn and an interrupted turn, and click `Retry`. | Before sending, an unconfigured pre-flight state explains the missing executor and offers setup without letting the user submit into a guaranteed failure. Failed and interrupted turns show a clear readable reason and a 1-click `Retry` action that preserves conversation history without duplicating the original error turn. |
| S-484.5 | Navigate `/p/agent` with keyboard only: open suggestions, open a popover, open `Right Inspector`, press `Shift+Tab` inside the composer textarea versus outside it, press `Escape`, and trigger `Mod+N` / `Mod+.`. | `Shift+Tab` toggles `Plan` mode only while focus is inside the composer textarea and preserves reverse tab navigation everywhere else. `Mod+N` opens a new chat and `Mod+.` toggles `Right Inspector`. `Escape` only dismisses the topmost open layer (suggestions, popover, drawer, or inspector) and never silently rejects a proposal or stops a running turn. |
| S-484.6 | Open Agent settings in a project with 15+ mixed checkout and platform skills in Light and Dark themes. Filter skills by name, inspect the enabled count and source badges, toggle a skill, and check the Platform MCP entry point. | The `Skills` tab includes search, an enabled/total counter (`tabular-nums`), and a clear provenance badge (`Project` vs `Platform`). Skill switches use the calm themed UI Kit style rather than loud default blue slabs. The link to Platform MCP settings (`/admin/platform/mcp` and `/admin/platform/mcp?tab=connect`) sits in the page header/callout above the tabs rather than buried below long tab lists. |
| S-484.7 | Open `Right Inspector` on Session A (with active `Changes` diff, `Plan`, `Runs`, and `Context`), then switch directly to Session B (empty, no plan, no changes) and back to Session A. | Switching sessions immediately clears Session A's inspector state (zero stale diff/plan/context flash from Session A inside Session B). Each tab (`Changes`, `Plan`, `Runs`, `Context`) renders a clean, actionable empty state when Session B has no data yet. |
| S-484.8 | In `Right Inspector` → `Context`, inspect the token breakdown, enter invalid auto-compaction thresholds (`500`, `2000000`, `"abc"`) then a valid integer (`64000`), trigger `/compact preserve file paths`, test **Decline** and **Apply**, and attempt `/compact` while a turn is actively running. | Breakdown lists top-5 consumers descending plus `Other` with `tabular-nums`. Invalid thresholds show inline validation errors without saving; valid threshold persists via `PATCH /sessions/:id/context-settings`. `/compact` renders a reviewable proposal before modifying context: **Decline** leaves context unchanged, **Apply** updates token count and timeline, and running `/compact` mid-run is blocked cleanly with a clear notice. |
| S-484.9 | Stream a single turn with 15+ tool calls and `TodoWrite` updates. While streaming, scroll upward to read earlier messages, then click the jump-to-latest `↓` pill. | `TodoWrite` pins cleanly without obscuring the transcript. Scrolling up disengages auto-scroll so the viewport never snaps back down while reading. A subtle jump-to-latest `↓` pill returns smoothly to live output on click. Collapsed `ToolGroup` aggregates cleanly without layout thrash. |
| S-484.10 | Attach a supported file via button, drag-and-drop an image, paste a screenshot from clipboard, and attempt: (a) a file `> 1 MB`, (b) an unsupported binary executable, (c) an image when the active model lacks vision capability, and (d) adding an attachment while a turn is running. | Valid attachments show removable preview chips with size and name. Oversized or unsupported files show clear inline localized errors without clearing the text draft. Images on a text-only model warn clearly before send. Attachments during a running turn bind cleanly to the queued follow-up message (or explicitly state why disabled). |
| S-484.11 | Type `/` and `$` in empty versus non-empty chats and navigate with arrow keys, `Enter`, `Tab`, and `Escape`. Run `/branch` in a populated chat. | `/` in an empty chat hides session-only commands (`/compact`, `/context`, `/branch`). `/branch` creates a branched session (`POST /sessions/:id/branch`) and switches to it cleanly. `$` filters enabled project/platform skills and inserts the selected skill without clobbering surrounding draft text. `Escape` closes the popup without clearing the draft. |

## References

- [ADR-0075](../../adr/0075-agent-ecosystem-surfaces-and-harness-onboarding.md)
- [S-364](./S-364-studio-agent-chats.md), [S-374](./S-374-agent-project-settings.md)
