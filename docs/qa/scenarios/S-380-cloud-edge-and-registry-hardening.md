---
id: S-380
title: Cloud edge, Registry, and public web endpoints enforce white-box input and auth boundaries
persona: platform-operator
area: security
priority: P0
status: active
release: false
modes: [local, secured]
surfaces: [api]
---

## Goal

Public-facing Gateway routes, Marketplace Registry APIs, and docs/web rendering endpoints reject unauthenticated mutations, spoofed attribution/proxy headers, handle squatting, path traversal, and untrusted HTML/MDX execution under a white-box attacker model.

## Prerequisites

- [ ] Gateway configured in `secured` mode with webhook HMAC verification and telemetry ingest enabled.
- [ ] Marketplace Registry service initialized with Ed25519 signing, storage, and cache adapters.
- [ ] Docs site and public web Marketplace package detail page reachable.

## Steps

| # | Action | Expected |
|---|---|---|
| S-380.1 | Send `GET`, `HEAD`, `POST`, `PUT`, `PATCH`, and `DELETE` requests to `/plugins/foo/widgets/bar.js` without authentication in local mode (`authEnabled: false`) and in secured mode | In local mode (`authEnabled: false`), `GET` and `HEAD` remain publicly reachable widget asset reads (`isPlatformPublicRoute` returns `true`) while `POST`, `PUT`, `PATCH`, and `DELETE` require authentication (`false`). In secured mode, all verbs including `GET` and `HEAD` require authentication (`isPlatformPublicRoute` returns `false`, returning HTTP `401` `KB_AUTH_REQUIRED`). |
| S-380.2 | Send a streaming `POST /webhooks/<plugin>/<event>` payload larger than the configured raw-body limit (`1 MiB`) when HMAC verification is active | Gateway aborts reading during `preParsing` once total bytes exceed the limit and returns HTTP `413` (`FST_ERR_CTP_BODY_TOO_LARGE`) without buffering unbounded memory. |
| S-380.3 | Send `POST /telemetry/v1/ingest` with caller-supplied `_tenantId`, `_source`, and `_ts` keys inside `event.tags` and `event.payload`; inspect Gateway `trustProxy` resolution with and without `GATEWAY_TRUST_PROXY` | `analytics.track` receives the authenticated `auth.namespaceId` as `_tenantId`, the validated `event.source` as `_source`, and the canonical timestamp as `_ts`; caller-supplied fields cannot overwrite them. `resolveTrustProxy` defaults to `'loopback'` when `GATEWAY_TRUST_PROXY` is unset. |
| S-380.4 | In Marketplace Registry: (a) publish `acme/pkg-a` as `ns-1`, then attempt to publish `acme/pkg-b` as `ns-2` (including concurrently); (b) call `PATCH /api/v1/packages/acme/pkg-a/meta` with `identity`, `version`, `name`, or invalid value types (`keywords: "str"`, `description: 123`); (c) call read/mutation methods with traversal segments (`../etc`) or invalid `GET /api/v1/resolve` / `ttlDays`; (d) request `GET /api/v1/packages?q=<129 chars>` and valid search queries; (e) call `resolveIdentity` twice without mutations, then mutate (public or private) and call again | (a) Handle squatting by `ns-2` is rejected with HTTP `403` `FORBIDDEN` even under concurrent publishes (serialized per `authorHandle.toLowerCase()`), while `ns-1` can publish `acme/pkg-b`; canonical handle rules apply unconditionally. (b) Immutable or wrongly typed metadata fields are rejected with HTTP `422` (`INVALID_MANIFEST` / `INVALID_METADATA`), while valid descriptive fields succeed; non-owner mutations return `403` and missing packages return `404` (never `500`). (c) Invalid addresses fail with `INVALID_MANIFEST` (`422`), missing/invalid `/api/v1/resolve` `identity` returns `400`, and invalid `ttlDays` returns `400`. (d) Queries over 128 chars return HTTP `400`, and valid queries filter the cached catalog index without writing per-query cache keys. (e) Repeated `resolveIdentity` calls call `storage.list()` once, and any mutation invalidates the resolve cache generation immediately. |
| S-380.5 | Request Docs `GET /api/search-index?locale=../../etc`, inspect `SearchModal` highlight rendering and slug guards, render an untrusted Marketplace README containing `<script>`, `<img onerror>`, MDX `{process.env}`, mismatched/multiline inline code spans, 4-space pseudo-fences, backtick-in-info-string fences, reference links (`[1]: javascript:...`), HTML-entity/backslash link schemes, and `/\evil.example`, and request `/.well-known/security.txt` and `/.env` / `/.git/config` | Non-allowlisted locales return HTTP `400` without reading outside `content/<locale>`. `SearchModal` renders highlighted matches as React `<mark>` nodes with no `dangerouslySetInnerHTML` and rejects protocol-relative, backslash, and control-char navigation slugs. Untrusted Marketplace READMEs render through a pure React Markdown renderer (`renderSafeReadmeMarkdown`) without `compileMDX` or `dangerouslySetInnerHTML`, neutralizing every lexer differential and non-allowlisted URL scheme (`referrerPolicy="no-referrer"` on images). `/.well-known/security.txt` serves RFC 9116 disclosure metadata while dotfiles (`/\.(?!well-known/)`) return `404`, and public `/security` copy describes isolation tiers accurately. |
| S-380.6 | Pass protocol-relative, backslash, leading/trailing-whitespace, and ASCII control-character return targets (`/\t/evil.example`, `/\r/evil.example`, `/\n/evil.example`, `/\0/evil.example`, `/\x7f/evil.example`, `/dashboard\evil`, `" /dashboard"`) to Gateway OAuth `validateReturnTo` | `validateReturnTo` rejects control characters (`[\u0000-\u001f\u007f]`), backslashes, untrimmed whitespace, and any input whose parsed WHATWG URL escapes the synthetic origin or normalizes to a leading-`//` pathname, collapsing every rejected value to `'/'` so OAuth callbacks never leak `#linkProof` or redirect authenticated sessions off-origin. |
