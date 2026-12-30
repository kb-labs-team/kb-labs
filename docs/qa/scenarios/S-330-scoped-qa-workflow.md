---
id: S-330
title: QA — scope workflow checks to selected workspace packages
persona: developer
area: quality
priority: P1
status: historical
release: false
superseded_by: S-477
modes: [local]
surfaces: [cli]
---

## User value

A developer can run only the workspace packages relevant to a task and see the
selected scope in the workflow's QA result, while required build prerequisites
are still checked.

## Preconditions

- [ ] The project has the QA plugin and a working `kb-devkit` configuration.
- [ ] `kb-create` is a discovered workspace package with a `test` task.
- [ ] The project has the `native-agent-qa-dogfood` workflow from S-329.
- [ ] For S-330.3, the workspace has a discovered package that has no matching `test` task variant (for example, `@fixture/without-test` in the DevKit CLI fixture).

## Steps

| # | Action | Expected |
|---|---|---|
| S-330.1 | Run `kb qa run --tasks test --packages kb-create --json` from the workspace root | The QA command asks DevKit to run `test` for `kb-create`. The result includes the selected package's task result; task prerequisites may also run for packages required to build the selected package, but unrelated package tests are not scheduled. |
| S-330.2 | Run `kb workflow run --workflow-id=native-agent-qa-dogfood --input '{"task":"Make a small change in kb-create","run_review":false,"qa_packages":"kb-create"}'`, wait for completion, then inspect the `qa` step with `kb workflow runs view <runId> --json=all` | The workflow passes `kb-create` as the QA package scope. The QA step succeeds only when a task was scheduled and the result identifies the selected package; package-specific task failures remain visible. If `qa_packages` is omitted, QA runs the configured full `test` task. |
| S-330.3 | Run `kb qa run --tasks test --packages @fixture/without-test --json` for a discovered package with no matching `test` task | The command exits unsuccessfully with `KB_RUNTIME_INPUT_INVALID`; the message names `@fixture/without-test` and `test`, and the hint directs the developer to check package categories and task variants in `devkit.yaml`. |
