---
id: S-404
title: Platform local config layer and full provenance tracing
persona: solo-developer
area: config
priority: P1
status: active
release: false
modes: [local, secured]
surfaces: [cli]
---

## User value

As a solo developer working in a shared repository, I want to keep machine-specific overrides in an ignored `.kb/kb.config.local.jsonc` layer and inspect how every effective configuration value was assembled and overridden so I never leak sensitive local settings into git or guess where a value came from.

## Prerequisites

- [ ] A registered project on a local or secured KB Labs platform with a base `.kb/kb.config.jsonc` defining at least `platform.adapterOptions.llm.model` and `platform.adapterOptions.llm.apiKey`.

## Steps

| # | Action | Expected |
|---|---|---|
| S-404.1 | Place `.kb/kb.config.local.jsonc` in the platform root overriding a field defined in `.kb/kb.config.jsonc`, then run `kb config show --trace --json` and `kb config get <key> --trace --json` | The effective value comes from layer `local` (beating `platform`), `layers` lists `platform` before `local`, and the field's `history` contains both the lower `platform` `set` entry and the winning `local` `replace` entry with `overridden: true`. |
| S-404.2 | Set a sensitive field (`platform.adapterOptions.llm.apiKey`) in both `.kb/kb.config.jsonc` and `.kb/kb.config.local.jsonc`, then run `kb config show --overrides-only --field adapterOptions.llm --json` | Only overridden keys under `adapterOptions.llm` are returned, and raw secret values are replaced with `***REDACTED***` in both the effective `value` and every entry of `history`. |
| S-404.3 | Place a conflicting value in `<platformRoot>/.kb/kb.config.override.json` (`container` layer) while `.kb/kb.config.local.jsonc` (`local`) and `.kb/kb.config.jsonc` (`platform`) also define it, then run `kb config show --trace --json` | Precedence `manifest < generated < platform < local < container < project < overlay` holds (`container` beats `local`, which beats `platform`), and `history` records all three steps in low-to-high order. |
| S-404.4 | Write malformed JSONC to `<platformRoot>/.kb/kb.config.local.jsonc` and run `kb config show --json` | The command fails closed with exit code 1 and an ADR-0049 error envelope using code `KB_CONFIG_INVALID` naming the exact `.kb/kb.config.local.jsonc` path. |
