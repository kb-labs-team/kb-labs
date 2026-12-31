---
id: S-026
title: Marketplace registry — Publish a plugin package
persona: plugin-author
area: marketplace
priority: P1
status: active
release: false
modes: [local, secured]
surfaces: [cli]
---

## Goal

A plugin author publishes a built plugin package to a configured KB Labs registry and verifies that the published version can be installed.

## Prerequisites

- [ ] A valid plugin package with `package.json` fields `name`, `version`, and `kb.manifest`.
- [ ] The author is authenticated to a disposable test registry.

## Steps

| # | Action | Expected |
|---|---|---|
| S-026.1 | From the plugin root, run `kb hub publish` | The registry response identifies the package name, version, visibility, and install command. |
| S-026.2 | Inspect the test registry entry | Registry metadata identifies the same package name and version as `package.json`. |
| S-026.3 | In a disposable project, run `kb marketplace install <package-name>@<version>` | The exact published version is installed and recorded in the project lock. |
| S-026.4 | From a directory without a KB Labs plugin `package.json`, run `kb hub publish` | CLI reports that it cannot read the package manifest and instructs the author to run from the plugin root. |
| S-026.5 | Change the tarball contents without changing the package version, then run `kb hub publish` again | The registry returns HTTP 409 with `VERSION_ALREADY_EXISTS` and says that published versions are immutable and require a version bump. The original version integrity and tarball remain unchanged. |
| S-026.6 | From a `local` or `secured` Platform A with its own session/credentials, publish to a separate Remote Registry B via `KB_REGISTRY_TOKEN`, `--registry <B>`, or `kb hub auth login --registry <B>` | The HTTP request is sent strictly to Registry B's origin carrying Registry B's token (`Authorization: Bearer <B-token>`). Platform A's session and credentials are never sent to B, and the request host is never rewritten to Platform A. |
| S-026.7 | From Platform A (with valid credentials for A), run `kb hub publish --registry <B>` with no `KB_REGISTRY_TOKEN`, no token for B in `~/.kb/tokens.json`, and no session/machine credential for B | The command fails closed before sending any network request with `KB_AUTH_REQUIRED` naming Registry B's URL, and never falls back to Platform A's session, machine credential, or token. |
| S-026.8 | While signed in to Platform A, register a separate Hub publisher account via `kb hub auth register --registry <B> --handle alice`; also test `kb hub publish --registry <B>` before registering | `kb hub auth register` reserves the globally unique handle `alice` under the dedicated `registry-author` role (`registry:publish`), returns 8 single-use recovery codes once, and saves a scoped Hub PAT under Registry B's origin in `~/.kb/tokens.json`. Publishing before Hub sign-in fails closed with `KB_AUTH_REQUIRED`, explicitly explaining that the Hub publisher account is separate from Platform A's login and showing exact `kb hub auth register` / `kb hub auth login` commands. |
| S-026.9 | Run `kb hub auth recover --registry <B>` with one valid recovery code and a new password, then attempt to reuse the old PAT and consumed recovery code | Recovery atomically consumes the code, updates credentials, revokes all prior Hub sessions, prior PATs, and remaining old recovery codes, and issues and saves a fresh scoped Hub PAT plus a new set of recovery codes. Reusing the old PAT or consumed recovery code fails with `KB_AUTH_REQUIRED`. |
| S-026.10 | Publish a tarball containing unresolved `workspace:*`, path traversal, mismatched `package.json`/declarative descriptor, a caller missing `registry:publish` or matching `RegistryPublisherPrincipal` handle, or targeting reserved `@kb-labs/*` without official publisher authorization | Registry performs bounded non-executing archive inspection (never importing publisher JS) and fails closed with `ARCHIVE_INVALID` (`422`), `KB_AUTH_FORBIDDEN` (`403`), or `OFFICIAL_NAMESPACE_FORBIDDEN` (`403`). Official namespace rejections explain how to scaffold under the author's own handle (`--mode standalone --author <handle>`). |

Publishing to the registry is plugin-author and registry-maintainer tooling, not a platform-core release requirement.
