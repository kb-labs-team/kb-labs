---
id: S-314
title: QA — inspect case evidence and runtime matrix gaps
persona: developer
area: qa
priority: P1
status: active
release: false
modes: [local]
surfaces: [cli]
---

## Preconditions

- The repository contains the QA case catalog and test sources.

## Steps

| # | Action | Expected |
|---|---|---|
| S-314.1 | Run `kb qa cases inventory show --json` from the repository root | The versioned inventory lists every case step with its release status, scope classification, declared modes and surfaces, and source-backed test claims. It summarizes active release-step ownership and explicitly marks OS and runtime applicability as undeclared on individual Markdown files while loading required Release 1 profiles from `docs/qa/release-profiles.yaml`. Step-level execution-model applicability is `DECLARED` only where the case has an explicit profile declaration; each declaration is reported as an expectation with `NOT EVALUATED`, never as a run result. The inventory identifies both `local` (macOS and Linux) and `secured` (self-hosted Linux) as required Release 1 gating modes, and in-process, subprocess, and worker-pool models as required only for relevant steps. The report does not infer run results, config provenance, or artifact identity from test claims. |
