---
id: S-336
title: Studio — First-run project onboarding with create or connect
persona: solo-developer
area: studio
priority: P1
status: active
release: true
modes: [local, secured]
surfaces: [studio]
---

## User value

As a developer opening Studio without a registered project, I can authenticate when required and then create a project folder or connect one I already own, so I can start work before entering the main Studio and without modifying an existing repository.

## Prerequisites

- [ ] One local-mode fixture and one secured-mode fixture are available; each has an empty project registry. The secured fixture has valid and invalid login credentials.
- [ ] A temporary parent directory is writable by the Host. In a container deployment, the path entered in Studio is the absolute path visible to the Host and must be mounted there.
- [ ] A separate existing folder contains a marker file whose contents can be checked after registration.
- [ ] Browser storage can contain an absent, valid, or stale `kb-studio-active-project` ID.

## Steps

| # | Action | Expected |
|---|---|---|
| S-336.1 | Open Studio at `/` with an empty registry in local mode; then open a protected deep URL in a fresh secured browser session and sign in. | Local mode skips the login screen and opens a full-screen `project-onboarding` view headed `Set up your first project`. Secured mode shows login first, remains on login after invalid credentials, then opens the same onboarding after successful authentication. In both modes the onboarding offers `Create new` and `Connect existing` and shows no main Studio shell, sidebar, dashboard, project selector, or status bar before a project is selected. |
| S-336.2 | Open an onboarding deep link while the registry is empty and `kb-studio-active-project` contains a stale ID; hold the project request, then return an error and retry with an empty success. | While loading, `project-registry-loading` is visible and the main shell is absent. On error, Studio shows `Projects unavailable` and `Studio could not load registered projects. Retry to try again.` with a `Retry` button; it preserves stale storage and does not show onboarding or the main shell. Only after the retry returns HTTP 200 with an empty registry does Studio show onboarding, clear or ignore the stale ID, and preserve the full intended URL (pathname, query, and hash) for after setup. |
| S-336.3 | In `Create new`, choose `Choose parent folder` and select a writable temporary parent directory whose path contains spaces and Unicode. | Studio calls the Host folder picker and places the returned absolute path, preserving spaces and Unicode, in the editable `Parent folder` field. |
| S-336.4 | With a value already in `Parent folder`, open the picker and cancel. | The picker returns no path; the field keeps its prior value and no project is created or registered. |
| S-336.5 | Make the Host picker unavailable and request a folder selection. | Studio shows `Folder picker unavailable on this Host. Enter an absolute path visible to Host.`; the path field remains editable and unchanged, and creation can continue through manual entry. |
| S-336.6 | In `Create new`, enter a valid project alias and a new folder name containing spaces and Unicode; submit `Create project` using the selected or manually entered Host-visible parent path. | The Host creates the folder at exactly `<parentPath>/<folderName>`, registers it with the requested alias and path, and Studio selects it before revealing the main shell. Studio resumes the intended deep URL including its query and hash; when setup began at `/`, it opens the Dashboard. An empty folder is valid; creation does not require generating `.kb/` files. |
| S-336.7 | In `Create new`, target a folder that already exists and contains a marker file; submit the request. | Studio reports a catalogued `KB_RUNTIME_INPUT_INVALID` error that the destination already exists, remains in onboarding, and does not show the main shell. The registry is unchanged, and the folder and marker contents are unchanged. |
| S-336.8 | In `Connect existing`, choose `Choose project folder`, select the existing folder containing the marker file whose path contains spaces and Unicode, and register it. | Studio places the selected absolute path, preserving spaces and Unicode, in the editable `Project folder` field, registers and selects it, then reveals the main shell and resumes the intended deep URL. Its path is the registered canonical path; the marker is unchanged, and registration creates no `.kb/` files. |
| S-336.9 | Refresh Studio after successful setup in secured mode; repeat in local mode. | Secured mode restores the existing login session and selected project; local mode opens without a human login. Both modes show the main shell for the still-registered project and do not return to onboarding. A valid selected project ID is retained; an invalid ID in a non-empty registry is replaced with a registered project before the shell renders. |
| S-336.10 | In Studio, unregister the only registered project and open or refresh a protected Studio URL. | Once the registry confirms it is empty, Studio clears the selected project and returns to the full-screen onboarding gate. It does not expose the main shell with a stale project ID. The project directory remains untouched. |
| S-336.11 | In onboarding, enter an invalid project alias and valid destination fields; submit `Create project`. | Studio displays the alias validation message, sends no create request, creates no folder, leaves the registry empty, and remains in onboarding. |

## Release 1 scope

Part of Release 1 **WOW-1** and the **Foreign-Repo Smoke Gate** (see [stable-release-plan.md](../../product/stable-release-plan.md)): with the default local profile and no `OPENAI_API_KEY`, Studio connects an existing plain TS/JS Git repository without `devkit.yaml` or `.kb/` and without modifying the repository or creating `.kb/`. Switching across multiple connected projects is covered by [S-196](S-196-multiple-projects-current-context.md).
