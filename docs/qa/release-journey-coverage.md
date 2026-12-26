# Case-First QA Coverage

> Moved from public docs (`/guides/release-journey-coverage`) to internal repository docs per ADR-0069.

The QA case catalog in `docs/qa/scenarios/` is the source of truth for product
flows. Tests claim the steps they verify, and run results determine whether each
step passed. Coverage is not declared in case frontmatter.

## Validate cases and claims

```bash
kb qa cases list
kb qa cases validate
```

`validate` checks frontmatter, step ids, and test claims. Each step uses its
case id followed by a stable number, such as `S-010.4`. Journey steps declare
`cases=["S-010.4"]`, Playwright test titles include `@S-020.3`, and Go or
Vitest tests put `// case: S-023.2` directly above the test.

### Declare execution-model applicability

When a step depends on a plugin execution model, declare only the relevant
models in that case's optional `## Profile applicability` table:

```md
## Profile applicability

| Step | Execution models |
|---|---|
| S-243.6 | in-process, subprocess, worker-pool |
```

`kb qa cases validate` checks the step IDs and model names. `kb qa cases
inventory --json` reports the declaration as an expectation with
`evaluation: NOT EVALUATED`; it does not prove that a test ran or passed. OS
and runtime coverage remain separate profile dimensions.

## Generate coverage

The JSON output is the machine-readable coverage source used by local release
checks and the generated matrix below. Refresh the matrix after case or test
claim changes with:

```bash
mkdir -p .kb/qa
kb qa coverage show --level all --mode local --json > .kb/qa/case-coverage-local.json
kb qa coverage show --level all --mode secured --json > .kb/qa/case-coverage-secured.json
node scripts/generate-qa-case-coverage-docs.mjs
```

To enforce the release level, include a run result produced by a journey or test
runner:

```bash
kb qa coverage show --level release --mode local --run .journey/reports/service-local.json
```

The JSON schema is versioned as `kb.qa-case-coverage/v1`. Each applicable step
reports `PASS`, `FAIL`, `NOT RUN`, or `NOT COVERED`; cases outside the selected
install mode report `NOT REQUIRED`. Release coverage passes only when every
active release case passes all of its steps with an executed journey or e2e
claim. Unit claims alone do not satisfy a release case.

### Evidence-backed coverage pilot

The evidence-backed mode adds an independent candidate/profile check and
verified configuration and log artifacts to the result. Keep the expected
candidate and profile in a separate plan file, then run:

```bash
kb qa coverage show --level release --mode local --evidence \
  --evidence-plan .journey/evidence-plan.json \
  --run .journey/reports/installer-case-local-agent-commit-default.json --json
```

The installed journey currently collects this evidence for `PC-001.2`: its
case-run record identifies the validated release-catalog SHA-256 digest and
observed run profile, and links the redacted installed config and the actual
invocations recorded for that install step. The artifacts live below the
run-record directory and their SHA-256 digests are checked by the coverage
command. A missing artifact or a plan mismatch reports `INCOMPLETE`; the
journey's observed `PASS` or `FAIL` remains separate. This pilot does not
provide evidence for other case steps.

Projects can keep their catalog elsewhere by setting `qa.casesPath` in their
plugin configuration. The default is `docs/qa/scenarios`.

<!-- generated-case-coverage:start -->

### local mode

| Case | Step coverage | Case result |
| --- | --- | --- |
| PC-001 — Clean V2 install from released artifacts | PC-001.1: NOT RUN<br />PC-001.2: NOT RUN<br />PC-001.3: NOT RUN<br />PC-001.4: NOT RUN<br />PC-001.5: NOT RUN<br />PC-001.6: NOT RUN<br />PC-001.7: NOT RUN<br />PC-001.8: NOT RUN<br />PC-001.9: NOT RUN<br />PC-001.10: NOT RUN<br />PC-001.11: NOT RUN<br />PC-001.12: NOT RUN<br />PC-001.13: NOT RUN<br />PC-001.14: NOT RUN<br />PC-001.15: NOT RUN<br />PC-001.16: NOT RUN<br />PC-001.17: NOT RUN<br />PC-001.18: NOT RUN<br />PC-001.19: NOT RUN | NOT RUN |
| PC-002 — PC-002 — Start the V2 host and confirm services | PC-002.1: NOT RUN<br />PC-002.2: NOT RUN<br />PC-002.3: NOT RUN<br />PC-002.4: NOT COVERED<br />PC-002.5: NOT RUN<br />PC-002.6: NOT RUN<br />PC-002.7: NOT RUN<br />PC-002.8: NOT RUN | NOT COVERED |
| PC-003 — PC-003 — Diagnose platform health | PC-003.1: NOT RUN<br />PC-003.2: NOT RUN<br />PC-003.3: NOT RUN | NOT RUN |
| PC-004 — PC-004 — Restart and recover host services | PC-004.1: NOT RUN<br />PC-004.2: NOT RUN<br />PC-004.3: NOT RUN | NOT RUN |
| S-002 — Solo — First project workflow | S-002.1: NOT RUN<br />S-002.2: NOT RUN<br />S-002.3: NOT RUN<br />S-002.4: NOT RUN<br />S-002.5: NOT RUN<br />S-002.6: NOT RUN | NOT RUN |
| S-003 — S-003 — Scaffold and link a plugin author’s local loop | S-003.1: NOT RUN<br />S-003.2: NOT RUN<br />S-003.3: NOT RUN<br />S-003.4: NOT RUN<br />S-003.5: NOT RUN<br />S-003.6: NOT RUN<br />S-003.7: NOT COVERED<br />S-003.8: NOT COVERED | NOT COVERED |
| S-005 — S-005 — Team member connects to a secured platform | S-005.1: NOT RUN<br />S-005.2: NOT RUN<br />S-005.3: NOT RUN<br />S-005.4: NOT RUN<br />S-005.5: NOT RUN<br />S-005.6: NOT RUN<br />S-005.7: NOT RUN | NOT RUN |
| S-006 — Workflow — Create and validate the starter YAML definition | S-006.1: NOT COVERED<br />S-006.2: NOT COVERED<br />S-006.3: NOT RUN<br />S-006.4: NOT COVERED<br />S-006.5: NOT COVERED | NOT COVERED |
| S-007 — S-007 — Run a workflow with inputs | S-007.1: NOT RUN<br />S-007.2: NOT RUN<br />S-007.3: NOT RUN<br />S-007.4: NOT RUN | NOT RUN |
| S-008 — Workflow — Cancel an active run | S-008.1: NOT RUN<br />S-008.2: NOT RUN<br />S-008.3: NOT RUN<br />S-008.4: NOT RUN | NOT RUN |
| S-009 — S-009 — Inspect workflow history and logs | S-009.1: NOT RUN<br />S-009.2: NOT RUN<br />S-009.3: NOT RUN<br />S-009.4: NOT RUN | NOT RUN |
| S-010 — Marketplace — Install plugin | S-010.1: NOT RUN<br />S-010.2: NOT RUN<br />S-010.3: NOT RUN<br />S-010.4: NOT RUN<br />S-010.5: NOT RUN<br />S-010.6: NOT RUN<br />S-010.7: NOT RUN | NOT RUN |
| S-011 — Marketplace — Enable and disable an installed plugin | S-011.1: NOT RUN<br />S-011.2: NOT RUN<br />S-011.3: NOT RUN<br />S-011.4: NOT RUN<br />S-011.5: NOT RUN<br />S-011.6: NOT RUN | NOT RUN |
| S-012 — Marketplace — Update an installed plugin pin | S-012.1: NOT RUN<br />S-012.2: NOT RUN<br />S-012.3: NOT RUN<br />S-012.4: NOT RUN | NOT RUN |
| S-014 — Commit plugin — Generate a commit with a real LLM | S-014.1: NOT RUN<br />S-014.2: NOT RUN<br />S-014.3: NOT RUN | NOT RUN |
| S-015 — AI Code Review — Review repository changes | S-015.1: NOT RUN<br />S-015.2: NOT RUN<br />S-015.3: NOT RUN<br />S-015.4: NOT RUN | NOT RUN |
| S-016 — Mind — Index and search project content | S-016.1: NOT COVERED<br />S-016.2: NOT COVERED<br />S-016.3: NOT COVERED<br />S-016.4: NOT COVERED<br />S-016.5: NOT COVERED<br />S-016.6: NOT COVERED | NOT COVERED |
| S-017 — Configure the platform LLM adapter with the user's own key | S-017.1: NOT RUN<br />S-017.2: NOT RUN<br />S-017.3: NOT RUN<br />S-017.4: NOT RUN<br />S-017.5: NOT RUN | NOT RUN |
| S-018 — Switch the platform LLM provider | S-018.1: NOT RUN<br />S-018.2: NOT RUN<br />S-018.3: NOT RUN | NOT RUN |
| S-020 — Studio — First login | S-020.1: NOT RUN<br />S-020.2: NOT RUN<br />S-020.3: NOT RUN<br />S-020.4: NOT RUN<br />S-020.5: NOT RUN<br />S-020.6: NOT RUN<br />S-020.7: NOT RUN | NOT RUN |
| S-021 — Studio — Inspect workflow runs for the selected project | S-021.1: NOT RUN<br />S-021.2: NOT RUN<br />S-021.3: NOT RUN<br />S-021.4: NOT RUN<br />S-021.5: NOT RUN | NOT RUN |
| S-022 — Studio — Trigger a workflow with declared inputs | S-022.1: NOT RUN<br />S-022.2: NOT RUN<br />S-022.3: NOT RUN<br />S-022.4: NOT RUN<br />S-022.5: NOT RUN | NOT RUN |
| S-023 — Platform — update from a new sealed index | S-023.1: NOT RUN<br />S-023.2: NOT RUN<br />S-023.3: NOT RUN<br />S-023.4: NOT RUN<br />S-023.5: NOT RUN<br />S-023.6: NOT RUN<br />S-023.7: NOT RUN<br />S-023.8: NOT RUN<br />S-023.9: NOT RUN<br />S-023.10: NOT RUN<br />S-023.11: NOT RUN<br />S-023.12: NOT RUN<br />S-023.13: NOT RUN<br />S-023.14: NOT RUN<br />S-023.15: NOT RUN<br />S-023.16: NOT RUN<br />S-023.17: NOT RUN<br />S-023.18: NOT RUN | NOT RUN |
| S-024 — Platform — rollback to a V2 snapshot | S-024.1: NOT RUN<br />S-024.2: NOT RUN<br />S-024.3: NOT RUN<br />S-024.4: NOT RUN<br />S-024.5: NOT RUN<br />S-024.6: NOT RUN<br />S-024.7: NOT RUN | NOT RUN |
| S-025 — Platform — diagnose and safely repair a V2 setup | S-025.1: NOT RUN<br />S-025.2: NOT RUN<br />S-025.3: NOT RUN<br />S-025.4: NOT RUN<br />S-025.5: NOT RUN<br />S-025.6: NOT RUN<br />S-025.7: NOT RUN<br />S-025.8: NOT RUN<br />S-025.9: NOT RUN<br />S-025.10: NOT RUN | NOT RUN |
| S-026 — Marketplace registry — Publish a plugin package | S-026.1: NOT COVERED<br />S-026.2: NOT COVERED<br />S-026.3: NOT COVERED<br />S-026.4: NOT COVERED<br />S-026.5: NOT RUN | NOT COVERED |
| S-027 — Workflow — Follow live progress from the CLI | S-027.1: NOT RUN<br />S-027.2: NOT RUN<br />S-027.3: NOT RUN<br />S-027.4: NOT RUN<br />S-027.5: NOT RUN<br />S-027.6: NOT RUN | NOT RUN |
| S-028 — Workflow — Run shell work and inspect its output | S-028.1: NOT RUN<br />S-028.2: NOT RUN<br />S-028.3: NOT RUN<br />S-028.4: NOT RUN<br />S-028.5: NOT RUN | NOT RUN |
| S-029 — S-029 — Workflow failure is visible and actionable | S-029.1: NOT RUN<br />S-029.2: NOT RUN<br />S-029.3: NOT RUN | NOT RUN |
| S-030 — Commit plugin — Long-running generation reports progress and can be cancelled | S-030.1: NOT RUN<br />S-030.2: NOT RUN<br />S-030.3: NOT RUN<br />S-030.4: NOT RUN | NOT RUN |
| S-033 — Platform team — Resolve and validate a composition before shipping | S-033.1: NOT COVERED<br />S-033.2: NOT COVERED<br />S-033.3: NOT COVERED | NOT COVERED |
| S-039 — Agent — Apply a V2 request as JSON | S-039.1: NOT RUN<br />S-039.2: NOT RUN<br />S-039.3: NOT RUN<br />S-039.4: NOT RUN | NOT RUN |
| S-040 — Human — complete the V2 interactive install | S-040.1: NOT RUN<br />S-040.2: NOT RUN<br />S-040.3: NOT RUN<br />S-040.4: NOT RUN | NOT RUN |
| S-041 — Authentication — local access and secured login | S-041.1: NOT RUN<br />S-041.2: NOT RUN<br />S-041.3: NOT RUN<br />S-041.4: NOT RUN<br />S-041.5: NOT RUN<br />S-041.6: NOT RUN<br />S-041.7: NOT RUN<br />S-041.8: NOT RUN<br />S-041.9: NOT RUN<br />S-041.10: NOT COVERED<br />S-041.12: NOT RUN<br />S-041.15: NOT RUN<br />S-041.17: NOT RUN<br />S-041.18: NOT RUN | NOT COVERED |
| S-043 — Projects — Register projects and isolate CLI extensions | S-043.1: NOT RUN<br />S-043.2: NOT RUN<br />S-043.3: NOT RUN<br />S-043.4: NOT RUN<br />S-043.5: NOT RUN<br />S-043.6: NOT RUN<br />S-043.7: NOT RUN | NOT RUN |
| S-044 — S-044 — Configure, inspect, and manage a workflow cron | S-044.1: NOT RUN<br />S-044.2: NOT RUN<br />S-044.3: NOT RUN<br />S-044.4: NOT RUN<br />S-044.5: NOT RUN<br />S-044.6: NOT RUN<br />S-044.7: NOT RUN<br />S-044.8: NOT RUN | NOT RUN |
| S-045 — MCP — Connect to a project tool catalog | S-045.1: NOT RUN<br />S-045.2: NOT RUN<br />S-045.3: NOT RUN<br />S-045.4: NOT RUN<br />S-045.5: NOT RUN<br />S-045.6: NOT RUN<br />S-045.7: NOT COVERED<br />S-045.8: NOT COVERED<br />S-045.10: NOT RUN | NOT COVERED |
| S-046 — Studio — Switch project context and inspect its extensions | S-046.1: NOT RUN<br />S-046.2: NOT RUN<br />S-046.3: NOT RUN<br />S-046.4: NOT RUN<br />S-046.5: NOT RUN<br />S-046.6: NOT RUN | NOT RUN |
| S-047 — S-047 — Uninstall a marketplace plugin | S-047.1: NOT RUN<br />S-047.2: NOT RUN<br />S-047.3: NOT RUN | NOT RUN |
| S-048 — Adapters — configure platform bindings and reject project overrides | S-048.1: NOT RUN<br />S-048.2: NOT RUN<br />S-048.3: NOT RUN<br />S-048.4: NOT RUN<br />S-048.5: NOT RUN<br />S-048.6: NOT RUN<br />S-048.7: NOT RUN | NOT RUN |
| S-050 — Platform — uninstall a V2 installation safely | S-050.1: NOT RUN<br />S-050.2: NOT RUN<br />S-050.3: NOT RUN<br />S-050.4: NOT RUN<br />S-050.5: NOT RUN<br />S-050.6: NOT RUN<br />S-050.7: NOT RUN<br />S-050.8: NOT RUN | NOT RUN |
| S-051 — Errors — show the unified actionable error envelope | S-051.1: NOT COVERED<br />S-051.2: NOT RUN<br />S-051.3: NOT RUN<br />S-051.4: NOT RUN<br />S-051.5: NOT RUN | NOT COVERED |
| S-052 — Platform — install and update across release channels | S-052.1: NOT RUN<br />S-052.2: NOT RUN<br />S-052.3: NOT RUN<br />S-052.4: NOT RUN<br />S-052.5: NOT RUN<br />S-052.6: NOT RUN | NOT RUN |
| S-053 — Platform — refuse incompatible release selections before mutation | S-053.1: NOT RUN<br />S-053.2: NOT RUN<br />S-053.3: NOT RUN<br />S-053.4: NOT RUN<br />S-053.5: NOT RUN<br />S-053.6: NOT RUN<br />S-053.7: NOT RUN<br />S-053.8: NOT RUN | NOT RUN |
| S-054 — Fresh install works with built-in default adapters | S-054.1: NOT RUN<br />S-054.2: NOT RUN<br />S-054.3: NOT RUN<br />S-054.4: NOT RUN<br />S-054.5: NOT RUN<br />S-054.6: NOT RUN<br />S-054.7: NOT RUN<br />S-054.8: NOT RUN<br />S-054.9: NOT COVERED<br />S-054.10: NOT RUN<br />S-054.11: NOT RUN<br />S-054.12: NOT RUN<br />S-054.13: NOT RUN<br />S-054.14: NOT RUN<br />S-054.15: NOT RUN<br />S-054.16: NOT RUN<br />S-054.17: NOT RUN<br />S-054.18: NOT COVERED<br />S-054.19: NOT COVERED<br />S-054.21: NOT RUN<br />S-054.22: NOT RUN<br />S-054.23: NOT RUN | NOT COVERED |
| S-055 — S-055 — See and manage project schedules in Studio | S-055.1: NOT RUN<br />S-055.2: NOT RUN<br />S-055.3: NOT RUN<br />S-055.4: NOT RUN | NOT RUN |
| S-056 — S-056 — Read workflow history after host restart | S-056.1: NOT RUN<br />S-056.2: NOT RUN<br />S-056.3: NOT RUN | NOT RUN |
| S-120 — Studio — Open the current dashboard | S-120.1: NOT RUN<br />S-120.2: NOT RUN<br />S-120.4: NOT RUN<br />S-120.5: NOT RUN<br />S-120.6: NOT RUN<br />S-120.7: NOT RUN | NOT RUN |
| S-121 — Studio — Inspect analytics and filter measured usage | S-121.1: NOT RUN<br />S-121.2: NOT RUN<br />S-121.3: NOT RUN<br />S-121.4: NOT RUN<br />S-121.5: NOT RUN<br />S-121.6: NOT COVERED<br />S-121.7: NOT RUN | NOT COVERED |
| S-123 — Studio — Use the installed Commit plugin page | S-123.1: NOT RUN<br />S-123.2: NOT RUN<br />S-123.3: NOT RUN<br />S-123.4: NOT RUN<br />S-123.5: NOT RUN<br />S-123.6: NOT RUN | NOT RUN |
| S-124 — Projects — Inspect, register, and remove project registrations | S-124.1: NOT COVERED<br />S-124.2: NOT COVERED<br />S-124.3: NOT COVERED<br />S-124.4: NOT COVERED<br />S-124.5: NOT COVERED<br />S-124.6: NOT COVERED<br />S-124.7: NOT RUN<br />S-124.8: NOT COVERED<br />S-124.9: NOT COVERED<br />S-124.10: NOT RUN<br />S-124.11: NOT RUN<br />S-124.12: NOT COVERED<br />S-124.13: NOT RUN<br />S-124.14: NOT RUN | NOT COVERED |
| S-140 — MCP — Call project tools safely across projects | S-140.1: NOT RUN<br />S-140.2: NOT RUN<br />S-140.3: NOT RUN<br />S-140.4: NOT RUN<br />S-140.5: NOT RUN<br />S-140.6: NOT RUN<br />S-140.7: NOT RUN | NOT RUN |
| S-141 — Agent — Create and inspect a project session | S-141.1: NOT RUN<br />S-141.2: NOT RUN<br />S-141.3: NOT RUN<br />S-141.4: NOT RUN<br />S-141.5: NOT RUN<br />S-141.6: NOT RUN<br />S-141.7: NOT COVERED | NOT COVERED |
| S-143 — Workflow — Rerun a failed run | S-143.1: NOT RUN<br />S-143.2: NOT RUN<br />S-143.3: NOT RUN<br />S-143.4: NOT RUN | NOT RUN |
| S-144 — Workflow — Restart a run from a saved step | S-144.1: NOT COVERED<br />S-144.2: NOT COVERED<br />S-144.3: NOT COVERED<br />S-144.4: NOT COVERED | NOT COVERED |
| S-145 — Workflow — Approve or reject a pending step | S-145.1: NOT COVERED<br />S-145.2: NOT COVERED<br />S-145.3: NOT COVERED<br />S-145.4: NOT COVERED<br />S-145.5: NOT COVERED | NOT COVERED |
| S-160 — Commit plugin — Generate a commit with the deterministic journey LLM | S-160.1: NOT RUN<br />S-160.2: NOT RUN<br />S-160.3: NOT RUN<br />S-160.4: NOT RUN | NOT RUN |
| S-179 — S-179 — Fresh developer checkout loads workspace plugins | S-179.1: NOT RUN<br />S-179.2: NOT RUN<br />S-179.3: NOT RUN<br />S-179.4: NOT RUN<br />S-179.5: NOT RUN<br />S-179.6: NOT RUN<br />S-179.13: NOT RUN<br />S-179.14: NOT RUN<br />S-179.15: NOT RUN<br />S-179.16: NOT COVERED<br />S-179.17: NOT RUN<br />S-179.18: NOT RUN<br />S-179.19: NOT RUN<br />S-179.20: NOT COVERED<br />S-179.21: NOT COVERED<br />S-179.22: NOT COVERED<br />S-179.23: NOT COVERED<br />S-179.24: NOT COVERED<br />S-179.25: NOT RUN<br />S-179.26: NOT COVERED<br />S-179.27: NOT RUN<br />S-179.28: NOT RUN<br />S-179.29: NOT RUN<br />S-179.30: NOT RUN<br />S-179.31: NOT RUN<br />S-179.32: NOT COVERED<br />S-179.33: NOT RUN<br />S-179.34: NOT COVERED<br />S-179.35: NOT COVERED<br />S-179.36: NOT RUN<br />S-179.37: NOT RUN<br />S-179.38: NOT RUN<br />S-179.40: NOT COVERED<br />S-179.41: NOT RUN<br />S-179.42: NOT RUN<br />S-179.7: NOT COVERED<br />S-179.8: NOT COVERED<br />S-179.9: NOT COVERED<br />S-179.10: NOT RUN<br />S-179.11: NOT RUN<br />S-179.12: NOT RUN | NOT COVERED |
| S-181 — Installer — choose a channel and seal an install request | S-181.1: NOT RUN<br />S-181.2: NOT RUN<br />S-181.3: NOT RUN<br />S-181.4: NOT RUN<br />S-181.5: NOT RUN<br />S-181.6: NOT RUN | NOT RUN |
| S-185 — Workflow — submit and inspect a raw background job | S-185.1: NOT RUN<br />S-185.2: NOT RUN<br />S-185.3: NOT RUN<br />S-185.4: NOT RUN<br />S-185.5: NOT RUN | NOT RUN |
| S-187 — Install — select and register a local project | S-187.1: NOT RUN<br />S-187.2: NOT RUN<br />S-187.3: NOT RUN<br />S-187.4: NOT RUN<br />S-187.5: NOT RUN<br />S-187.6: NOT RUN<br />S-187.7: NOT RUN<br />S-187.8: NOT RUN<br />S-187.9: NOT RUN<br />S-187.10: NOT RUN<br />S-187.11: NOT RUN<br />S-187.12: NOT RUN | NOT RUN |
| S-191 — Analytics — persist and query local event data | S-191.1: NOT RUN<br />S-191.2: NOT RUN<br />S-191.3: NOT RUN<br />S-191.7: NOT RUN | NOT RUN |
| S-211 — Optional adapters — expose backend failures to callers and operators | S-211.1: NOT COVERED<br />S-211.2: NOT COVERED<br />S-211.3: NOT RUN<br />S-211.4: NOT RUN<br />S-211.5: NOT RUN<br />S-211.6: NOT RUN<br />S-211.7: NOT RUN | NOT COVERED |
| S-212 — Analytics — local adapter and scheduler mechanics | S-212.1: NOT RUN<br />S-212.2: NOT RUN<br />S-212.3: NOT RUN | NOT RUN |
| S-213 — Workflow — empty-queue polling mechanics | S-213.1: NOT RUN | NOT RUN |
| S-214 — Installer — diagnose invalid release indexes | S-214.1: NOT RUN<br />S-214.2: NOT RUN<br />S-214.3: NOT RUN<br />S-214.4: NOT RUN<br />S-214.5: NOT RUN<br />S-214.6: NOT COVERED<br />S-214.7: NOT COVERED<br />S-214.8: NOT RUN<br />S-214.9: NOT RUN<br />S-214.10: NOT RUN<br />S-214.11: NOT RUN<br />S-214.12: NOT RUN | NOT COVERED |
| S-215 — Plugin execution — required prompt input is actionable | S-215.1: NOT RUN | NOT RUN |
| S-218 — CLI prompts — reject empty choice lists as invalid input | S-218.1: NOT RUN | NOT RUN |
| S-219 — Configured notifier adapter publishes notifications | S-219.1: NOT RUN | NOT RUN |
| S-220 — Marketplace — report install and internal failures through the API boundary | S-220.1: NOT RUN<br />S-220.2: NOT RUN<br />S-220.3: NOT RUN<br />S-220.4: NOT RUN<br />S-220.5: NOT RUN<br />S-220.6: NOT RUN<br />S-220.7: NOT RUN<br />S-220.8: NOT RUN<br />S-220.9: NOT RUN<br />S-220.10: NOT RUN<br />S-220.11: NOT RUN | NOT RUN |
| S-221 — Gateway — validate project service URL identifiers | S-221.1: NOT RUN<br />S-221.2: NOT RUN | NOT RUN |
| S-223 — Platform — crash-safe version-root handoff and recovery failures | S-223.1: NOT RUN<br />S-223.2: NOT RUN<br />S-223.3: NOT RUN<br />S-223.4: NOT RUN<br />S-223.5: NOT RUN<br />S-223.6: NOT RUN | NOT RUN |
| S-224 — Install — diagnose project registration failure after apply | S-224.1: NOT RUN<br />S-224.2: NOT RUN<br />S-224.3: NOT RUN | NOT RUN |
| S-225 — Marketplace doctor reports a real store integrity mismatch | S-225.1: NOT RUN | NOT RUN |
| S-226 — Project runtime — report unhealthy service health as a typed error | S-226.1: NOT RUN | NOT RUN |
| S-227 — Runtime — resolve development platform adapter paths from one data root | S-227.1: NOT RUN | NOT RUN |
| S-228 — Analytics migration uses the platform data root | S-228.1: NOT RUN<br />S-228.2: NOT RUN | NOT RUN |
| S-237 — Tooling — supervise complete process trees | S-237.1: NOT RUN<br />S-237.2: NOT RUN<br />S-237.3: NOT RUN<br />S-237.4: NOT RUN<br />S-237.5: NOT RUN<br />S-237.6: NOT RUN<br />S-237.7: NOT RUN<br />S-237.8: NOT RUN<br />S-237.9: NOT RUN<br />S-237.10: NOT RUN<br />S-237.11: NOT RUN<br />S-237.12: NOT RUN<br />S-237.13: NOT RUN<br />S-237.14: NOT RUN<br />S-237.15: NOT COVERED<br />S-237.16: NOT COVERED<br />S-237.17: NOT RUN<br />S-237.18: NOT COVERED<br />S-237.19: NOT COVERED<br />S-237.20: NOT RUN<br />S-237.21: NOT RUN<br />S-237.22: NOT RUN<br />S-237.23: NOT RUN<br />S-237.24: NOT RUN<br />S-237.25: NOT COVERED<br />S-237.26: NOT RUN<br />S-237.27: NOT RUN<br />S-237.28: NOT RUN<br />S-237.29: NOT RUN<br />S-237.30: NOT RUN<br />S-237.31: NOT RUN<br />S-237.32: NOT RUN<br />S-237.33: NOT RUN<br />S-237.34: NOT RUN<br />S-237.35: NOT RUN<br />S-237.36: NOT RUN<br />S-237.37: NOT RUN<br />S-237.38: NOT RUN<br />S-237.39: NOT RUN<br />S-237.40: NOT RUN<br />S-237.41: NOT RUN<br />S-237.42: NOT RUN<br />S-237.43: NOT RUN<br />S-237.44: NOT RUN<br />S-237.45: NOT RUN<br />S-237.46: NOT RUN<br />S-237.47: NOT RUN<br />S-237.48: NOT RUN<br />S-237.49: NOT RUN<br />S-237.50: NOT RUN<br />S-237.51: NOT RUN<br />S-237.52: NOT RUN<br />S-237.53: NOT RUN<br />S-237.54: NOT RUN<br />S-237.55: NOT RUN<br />S-237.56: NOT RUN<br />S-237.57: NOT COVERED<br />S-237.58: NOT COVERED<br />S-237.59: NOT RUN<br />S-237.60: NOT COVERED<br />S-237.61: NOT COVERED<br />S-237.62: NOT COVERED<br />S-237.63: NOT COVERED<br />S-237.64: NOT RUN<br />S-237.65: NOT RUN<br />S-237.66: NOT RUN<br />S-237.67: NOT RUN<br />S-237.68: NOT RUN<br />S-237.69: NOT RUN<br />S-237.70: NOT RUN<br />S-237.71: NOT RUN<br />S-237.72: NOT RUN<br />S-237.73: NOT RUN<br />S-237.74: NOT RUN<br />S-237.75: NOT RUN | NOT COVERED |
| S-258 — Installed CLI help and actionable unknown-command hints | S-258.1: NOT RUN | NOT RUN |
| S-260 — Platform runtime refuses an unsupported Node.js engine | S-260.1: NOT RUN<br />S-260.2: NOT RUN<br />S-260.3: NOT RUN<br />S-260.4: NOT RUN<br />S-260.5: NOT RUN | NOT RUN |
| S-262 — Journey batch runs on GitHub with retrievable evidence | S-262.1: NOT RUN<br />S-262.2: NOT RUN<br />S-262.3: NOT COVERED<br />S-262.4: NOT RUN<br />S-262.5: NOT COVERED<br />S-262.6: NOT RUN | NOT COVERED |
| S-268 — Marketplace — resolve identities through ordered trusted sources | S-268.1: NOT RUN<br />S-268.2: NOT RUN<br />S-268.3: NOT RUN<br />S-268.4: NOT RUN<br />S-268.5: NOT RUN<br />S-268.6: NOT RUN<br />S-268.7: NOT RUN<br />S-268.8: NOT RUN<br />S-268.9: NOT RUN<br />S-268.13: NOT COVERED<br />S-268.14: NOT RUN<br />S-268.10: NOT RUN<br />S-268.11: NOT RUN<br />S-268.12: NOT RUN | NOT COVERED |

### secured mode

| Case | Step coverage | Case result |
| --- | --- | --- |
| PC-001 — Clean V2 install from released artifacts | PC-001.1: NOT RUN<br />PC-001.2: NOT RUN<br />PC-001.3: NOT RUN<br />PC-001.4: NOT RUN<br />PC-001.5: NOT RUN<br />PC-001.6: NOT RUN<br />PC-001.7: NOT RUN<br />PC-001.8: NOT RUN<br />PC-001.9: NOT RUN<br />PC-001.10: NOT RUN<br />PC-001.11: NOT RUN<br />PC-001.12: NOT RUN<br />PC-001.13: NOT RUN<br />PC-001.14: NOT RUN<br />PC-001.15: NOT RUN<br />PC-001.16: NOT RUN<br />PC-001.17: NOT RUN<br />PC-001.18: NOT RUN<br />PC-001.19: NOT RUN | NOT RUN |
| PC-002 — PC-002 — Start the V2 host and confirm services | PC-002.1: NOT RUN<br />PC-002.2: NOT RUN<br />PC-002.3: NOT RUN<br />PC-002.4: NOT COVERED<br />PC-002.5: NOT RUN<br />PC-002.6: NOT RUN<br />PC-002.7: NOT RUN<br />PC-002.8: NOT RUN | NOT COVERED |
| PC-003 — PC-003 — Diagnose platform health | PC-003.1: NOT RUN<br />PC-003.2: NOT RUN<br />PC-003.3: NOT RUN | NOT RUN |
| PC-004 — PC-004 — Restart and recover host services | PC-004.1: NOT RUN<br />PC-004.2: NOT RUN<br />PC-004.3: NOT RUN | NOT RUN |
| S-002 — Solo — First project workflow | S-002.1: NOT RUN<br />S-002.2: NOT RUN<br />S-002.3: NOT RUN<br />S-002.4: NOT RUN<br />S-002.5: NOT RUN<br />S-002.6: NOT RUN | NOT RUN |
| S-003 — S-003 — Scaffold and link a plugin author’s local loop | S-003.1: NOT RUN<br />S-003.2: NOT RUN<br />S-003.3: NOT RUN<br />S-003.4: NOT RUN<br />S-003.5: NOT RUN<br />S-003.6: NOT RUN<br />S-003.7: NOT COVERED<br />S-003.8: NOT COVERED | NOT COVERED |
| S-005 — S-005 — Team member connects to a secured platform | S-005.1: NOT RUN<br />S-005.2: NOT RUN<br />S-005.3: NOT RUN<br />S-005.4: NOT RUN<br />S-005.5: NOT RUN<br />S-005.6: NOT RUN<br />S-005.7: NOT RUN | NOT RUN |
| S-006 — Workflow — Create and validate the starter YAML definition | S-006.1: NOT COVERED<br />S-006.2: NOT COVERED<br />S-006.3: NOT RUN<br />S-006.4: NOT COVERED<br />S-006.5: NOT COVERED | NOT COVERED |
| S-007 — S-007 — Run a workflow with inputs | S-007.1: NOT RUN<br />S-007.2: NOT RUN<br />S-007.3: NOT RUN<br />S-007.4: NOT RUN | NOT RUN |
| S-008 — Workflow — Cancel an active run | S-008.1: NOT RUN<br />S-008.2: NOT RUN<br />S-008.3: NOT RUN<br />S-008.4: NOT RUN | NOT RUN |
| S-009 — S-009 — Inspect workflow history and logs | S-009.1: NOT RUN<br />S-009.2: NOT RUN<br />S-009.3: NOT RUN<br />S-009.4: NOT RUN | NOT RUN |
| S-010 — Marketplace — Install plugin | S-010.1: NOT RUN<br />S-010.2: NOT RUN<br />S-010.3: NOT RUN<br />S-010.4: NOT RUN<br />S-010.5: NOT RUN<br />S-010.6: NOT RUN<br />S-010.7: NOT RUN | NOT RUN |
| S-011 — Marketplace — Enable and disable an installed plugin | S-011.1: NOT RUN<br />S-011.2: NOT RUN<br />S-011.3: NOT RUN<br />S-011.4: NOT RUN<br />S-011.5: NOT RUN<br />S-011.6: NOT RUN | NOT RUN |
| S-012 — Marketplace — Update an installed plugin pin | S-012.1: NOT RUN<br />S-012.2: NOT RUN<br />S-012.3: NOT RUN<br />S-012.4: NOT RUN | NOT RUN |
| S-014 — Commit plugin — Generate a commit with a real LLM | S-014.1: NOT RUN<br />S-014.2: NOT RUN<br />S-014.3: NOT RUN | NOT RUN |
| S-015 — AI Code Review — Review repository changes | S-015.1: NOT RUN<br />S-015.2: NOT RUN<br />S-015.3: NOT RUN<br />S-015.4: NOT RUN | NOT RUN |
| S-016 — Mind — Index and search project content | S-016.1: NOT COVERED<br />S-016.2: NOT COVERED<br />S-016.3: NOT COVERED<br />S-016.4: NOT COVERED<br />S-016.5: NOT COVERED<br />S-016.6: NOT COVERED | NOT COVERED |
| S-017 — Configure the platform LLM adapter with the user's own key | S-017.1: NOT RUN<br />S-017.2: NOT RUN<br />S-017.3: NOT RUN<br />S-017.4: NOT RUN<br />S-017.5: NOT RUN | NOT RUN |
| S-018 — Switch the platform LLM provider | S-018.1: NOT RUN<br />S-018.2: NOT RUN<br />S-018.3: NOT RUN | NOT RUN |
| S-020 — Studio — First login | S-020.1: NOT RUN<br />S-020.2: NOT RUN<br />S-020.3: NOT RUN<br />S-020.4: NOT RUN<br />S-020.5: NOT RUN<br />S-020.6: NOT RUN<br />S-020.7: NOT RUN | NOT RUN |
| S-021 — Studio — Inspect workflow runs for the selected project | S-021.1: NOT RUN<br />S-021.2: NOT RUN<br />S-021.3: NOT RUN<br />S-021.4: NOT RUN<br />S-021.5: NOT RUN | NOT RUN |
| S-022 — Studio — Trigger a workflow with declared inputs | S-022.1: NOT RUN<br />S-022.2: NOT RUN<br />S-022.3: NOT RUN<br />S-022.4: NOT RUN<br />S-022.5: NOT RUN | NOT RUN |
| S-023 — Platform — update from a new sealed index | S-023.1: NOT RUN<br />S-023.2: NOT RUN<br />S-023.3: NOT RUN<br />S-023.4: NOT RUN<br />S-023.5: NOT RUN<br />S-023.6: NOT RUN<br />S-023.7: NOT RUN<br />S-023.8: NOT RUN<br />S-023.9: NOT RUN<br />S-023.10: NOT RUN<br />S-023.11: NOT RUN<br />S-023.12: NOT RUN<br />S-023.13: NOT RUN<br />S-023.14: NOT RUN<br />S-023.15: NOT RUN<br />S-023.16: NOT RUN<br />S-023.17: NOT RUN<br />S-023.18: NOT RUN | NOT RUN |
| S-024 — Platform — rollback to a V2 snapshot | S-024.1: NOT RUN<br />S-024.2: NOT RUN<br />S-024.3: NOT RUN<br />S-024.4: NOT RUN<br />S-024.5: NOT RUN<br />S-024.6: NOT RUN<br />S-024.7: NOT RUN | NOT RUN |
| S-025 — Platform — diagnose and safely repair a V2 setup | S-025.1: NOT RUN<br />S-025.2: NOT RUN<br />S-025.3: NOT RUN<br />S-025.4: NOT RUN<br />S-025.5: NOT RUN<br />S-025.6: NOT RUN<br />S-025.7: NOT RUN<br />S-025.8: NOT RUN<br />S-025.9: NOT RUN<br />S-025.10: NOT RUN | NOT RUN |
| S-026 — Marketplace registry — Publish a plugin package | S-026.1: NOT COVERED<br />S-026.2: NOT COVERED<br />S-026.3: NOT COVERED<br />S-026.4: NOT COVERED<br />S-026.5: NOT RUN | NOT COVERED |
| S-027 — Workflow — Follow live progress from the CLI | S-027.1: NOT RUN<br />S-027.2: NOT RUN<br />S-027.3: NOT RUN<br />S-027.4: NOT RUN<br />S-027.5: NOT RUN<br />S-027.6: NOT RUN | NOT RUN |
| S-028 — Workflow — Run shell work and inspect its output | S-028.1: NOT RUN<br />S-028.2: NOT RUN<br />S-028.3: NOT RUN<br />S-028.4: NOT RUN<br />S-028.5: NOT RUN | NOT RUN |
| S-029 — S-029 — Workflow failure is visible and actionable | S-029.1: NOT RUN<br />S-029.2: NOT RUN<br />S-029.3: NOT RUN | NOT RUN |
| S-030 — Commit plugin — Long-running generation reports progress and can be cancelled | S-030.1: NOT RUN<br />S-030.2: NOT RUN<br />S-030.3: NOT RUN<br />S-030.4: NOT RUN | NOT RUN |
| S-031 — Session expired — clear prompt to re-login | S-031.1: NOT RUN<br />S-031.2: NOT RUN<br />S-031.3: NOT RUN<br />S-031.4: NOT RUN | NOT RUN |
| S-033 — Platform team — Resolve and validate a composition before shipping | S-033.1: NOT COVERED<br />S-033.2: NOT COVERED<br />S-033.3: NOT COVERED | NOT COVERED |
| S-039 — Agent — Apply a V2 request as JSON | S-039.1: NOT RUN<br />S-039.2: NOT RUN<br />S-039.3: NOT RUN<br />S-039.4: NOT RUN | NOT RUN |
| S-040 — Human — complete the V2 interactive install | S-040.1: NOT RUN<br />S-040.2: NOT RUN<br />S-040.3: NOT RUN<br />S-040.4: NOT RUN | NOT RUN |
| S-041 — Authentication — local access and secured login | S-041.1: NOT RUN<br />S-041.2: NOT RUN<br />S-041.3: NOT RUN<br />S-041.4: NOT RUN<br />S-041.5: NOT RUN<br />S-041.6: NOT RUN<br />S-041.7: NOT RUN<br />S-041.8: NOT RUN<br />S-041.9: NOT RUN<br />S-041.10: NOT COVERED<br />S-041.12: NOT RUN<br />S-041.15: NOT RUN<br />S-041.17: NOT RUN<br />S-041.18: NOT RUN | NOT COVERED |
| S-042 — Team Admin — invite a member and issue a reset link | S-042.1: NOT RUN<br />S-042.2: NOT RUN<br />S-042.3: NOT RUN<br />S-042.4: NOT RUN<br />S-042.5: NOT RUN<br />S-042.6: NOT RUN | NOT RUN |
| S-043 — Projects — Register projects and isolate CLI extensions | S-043.1: NOT RUN<br />S-043.2: NOT RUN<br />S-043.3: NOT RUN<br />S-043.4: NOT RUN<br />S-043.5: NOT RUN<br />S-043.6: NOT RUN<br />S-043.7: NOT RUN | NOT RUN |
| S-044 — S-044 — Configure, inspect, and manage a workflow cron | S-044.1: NOT RUN<br />S-044.2: NOT RUN<br />S-044.3: NOT RUN<br />S-044.4: NOT RUN<br />S-044.5: NOT RUN<br />S-044.6: NOT RUN<br />S-044.7: NOT RUN<br />S-044.8: NOT RUN | NOT RUN |
| S-045 — MCP — Connect to a project tool catalog | S-045.1: NOT RUN<br />S-045.2: NOT RUN<br />S-045.3: NOT RUN<br />S-045.4: NOT RUN<br />S-045.5: NOT RUN<br />S-045.6: NOT RUN<br />S-045.7: NOT COVERED<br />S-045.8: NOT COVERED<br />S-045.10: NOT RUN | NOT COVERED |
| S-046 — Studio — Switch project context and inspect its extensions | S-046.1: NOT RUN<br />S-046.2: NOT RUN<br />S-046.3: NOT RUN<br />S-046.4: NOT RUN<br />S-046.5: NOT RUN<br />S-046.6: NOT RUN | NOT RUN |
| S-047 — S-047 — Uninstall a marketplace plugin | S-047.1: NOT RUN<br />S-047.2: NOT RUN<br />S-047.3: NOT RUN | NOT RUN |
| S-048 — Adapters — configure platform bindings and reject project overrides | S-048.1: NOT RUN<br />S-048.2: NOT RUN<br />S-048.3: NOT RUN<br />S-048.4: NOT RUN<br />S-048.5: NOT RUN<br />S-048.6: NOT RUN<br />S-048.7: NOT RUN | NOT RUN |
| S-050 — Platform — uninstall a V2 installation safely | S-050.1: NOT RUN<br />S-050.2: NOT RUN<br />S-050.3: NOT RUN<br />S-050.4: NOT RUN<br />S-050.5: NOT RUN<br />S-050.6: NOT RUN<br />S-050.7: NOT RUN<br />S-050.8: NOT RUN | NOT RUN |
| S-051 — Errors — show the unified actionable error envelope | S-051.1: NOT COVERED<br />S-051.2: NOT RUN<br />S-051.3: NOT RUN<br />S-051.4: NOT RUN<br />S-051.5: NOT RUN | NOT COVERED |
| S-052 — Platform — install and update across release channels | S-052.1: NOT RUN<br />S-052.2: NOT RUN<br />S-052.3: NOT RUN<br />S-052.4: NOT RUN<br />S-052.5: NOT RUN<br />S-052.6: NOT RUN | NOT RUN |
| S-053 — Platform — refuse incompatible release selections before mutation | S-053.1: NOT RUN<br />S-053.2: NOT RUN<br />S-053.3: NOT RUN<br />S-053.4: NOT RUN<br />S-053.5: NOT RUN<br />S-053.6: NOT RUN<br />S-053.7: NOT RUN<br />S-053.8: NOT RUN | NOT RUN |
| S-054 — Fresh install works with built-in default adapters | S-054.1: NOT RUN<br />S-054.2: NOT RUN<br />S-054.3: NOT RUN<br />S-054.4: NOT RUN<br />S-054.5: NOT RUN<br />S-054.6: NOT RUN<br />S-054.7: NOT RUN<br />S-054.8: NOT RUN<br />S-054.9: NOT COVERED<br />S-054.10: NOT RUN<br />S-054.11: NOT RUN<br />S-054.12: NOT RUN<br />S-054.13: NOT RUN<br />S-054.14: NOT RUN<br />S-054.15: NOT RUN<br />S-054.16: NOT RUN<br />S-054.17: NOT RUN<br />S-054.18: NOT COVERED<br />S-054.19: NOT COVERED<br />S-054.21: NOT RUN<br />S-054.22: NOT RUN<br />S-054.23: NOT RUN | NOT COVERED |
| S-055 — S-055 — See and manage project schedules in Studio | S-055.1: NOT RUN<br />S-055.2: NOT RUN<br />S-055.3: NOT RUN<br />S-055.4: NOT RUN | NOT RUN |
| S-056 — S-056 — Read workflow history after host restart | S-056.1: NOT RUN<br />S-056.2: NOT RUN<br />S-056.3: NOT RUN | NOT RUN |
| S-100 — Secured install — bootstrap and recover the first administrator | S-100.1: NOT RUN<br />S-100.2: NOT RUN<br />S-100.3: NOT RUN<br />S-100.4: NOT RUN<br />S-100.5: NOT RUN | NOT RUN |
| S-101 — Account — change your own password | S-101.1: NOT RUN<br />S-101.2: NOT RUN<br />S-101.3: NOT RUN | NOT RUN |
| S-102 — Account — inspect and revoke sessions, then log out | S-102.1: NOT RUN<br />S-102.2: NOT RUN<br />S-102.3: NOT RUN | NOT RUN |
| S-103 — Authentication — create, use, and revoke a personal API token | S-103.1: NOT RUN<br />S-103.2: NOT RUN<br />S-103.3: NOT RUN<br />S-103.4: NOT RUN<br />S-103.5: NOT RUN | NOT RUN |
| S-104 — Security — admins manage tenant access and members cannot manage users | S-104.1: NOT COVERED<br />S-104.2: NOT COVERED<br />S-104.3: NOT COVERED<br />S-104.4: NOT COVERED<br />S-104.5: NOT COVERED<br />S-104.6: NOT RUN<br />S-104.7: NOT RUN | NOT COVERED |
| S-105 — Team Admin — revoke or allow an invite to expire | S-105.1: NOT RUN<br />S-105.2: NOT RUN<br />S-105.3: NOT RUN<br />S-105.4: NOT RUN | NOT RUN |
| S-106 — Studio — administer users and invites | S-106.1: NOT RUN<br />S-106.2: NOT RUN<br />S-106.3: NOT RUN<br />S-106.4: NOT RUN<br />S-106.5: NOT RUN<br />S-106.6: NOT RUN | NOT RUN |
| S-107 — Studio — accept an invitation and activate an account | S-107.1: NOT RUN<br />S-107.2: NOT RUN<br />S-107.3: NOT RUN<br />S-107.4: NOT RUN | NOT RUN |
| S-108 — Studio — members cannot open user administration | S-108.1: NOT RUN<br />S-108.2: NOT RUN<br />S-108.3: NOT RUN | NOT RUN |
| S-109 — Authentication — sign in through a configured identity provider | S-109.1: NOT RUN<br />S-109.2: NOT RUN<br />S-109.3: NOT RUN<br />S-109.4: NOT RUN | NOT RUN |
| S-120 — Studio — Open the current dashboard | S-120.1: NOT RUN<br />S-120.2: NOT RUN<br />S-120.4: NOT RUN<br />S-120.5: NOT RUN<br />S-120.6: NOT RUN<br />S-120.7: NOT RUN | NOT RUN |
| S-121 — Studio — Inspect analytics and filter measured usage | S-121.1: NOT RUN<br />S-121.2: NOT RUN<br />S-121.3: NOT RUN<br />S-121.4: NOT RUN<br />S-121.5: NOT RUN<br />S-121.6: NOT COVERED<br />S-121.7: NOT RUN | NOT COVERED |
| S-123 — Studio — Use the installed Commit plugin page | S-123.1: NOT RUN<br />S-123.2: NOT RUN<br />S-123.3: NOT RUN<br />S-123.4: NOT RUN<br />S-123.5: NOT RUN<br />S-123.6: NOT RUN | NOT RUN |
| S-124 — Projects — Inspect, register, and remove project registrations | S-124.1: NOT COVERED<br />S-124.2: NOT COVERED<br />S-124.3: NOT COVERED<br />S-124.4: NOT COVERED<br />S-124.5: NOT COVERED<br />S-124.6: NOT COVERED<br />S-124.7: NOT RUN<br />S-124.8: NOT COVERED<br />S-124.9: NOT COVERED<br />S-124.10: NOT RUN<br />S-124.11: NOT RUN<br />S-124.12: NOT COVERED<br />S-124.13: NOT RUN<br />S-124.14: NOT RUN | NOT COVERED |
| S-140 — MCP — Call project tools safely across projects | S-140.1: NOT RUN<br />S-140.2: NOT RUN<br />S-140.3: NOT RUN<br />S-140.4: NOT RUN<br />S-140.5: NOT RUN<br />S-140.6: NOT RUN<br />S-140.7: NOT RUN | NOT RUN |
| S-141 — Agent — Create and inspect a project session | S-141.1: NOT RUN<br />S-141.2: NOT RUN<br />S-141.3: NOT RUN<br />S-141.4: NOT RUN<br />S-141.5: NOT RUN<br />S-141.6: NOT RUN<br />S-141.7: NOT COVERED | NOT COVERED |
| S-142 — Workspace Agent — Register a machine with a gateway | S-142.1: NOT COVERED<br />S-142.2: NOT COVERED<br />S-142.3: NOT COVERED<br />S-142.4: NOT COVERED<br />S-142.5: NOT RUN | NOT COVERED |
| S-143 — Workflow — Rerun a failed run | S-143.1: NOT RUN<br />S-143.2: NOT RUN<br />S-143.3: NOT RUN<br />S-143.4: NOT RUN | NOT RUN |
| S-144 — Workflow — Restart a run from a saved step | S-144.1: NOT COVERED<br />S-144.2: NOT COVERED<br />S-144.3: NOT COVERED<br />S-144.4: NOT COVERED | NOT COVERED |
| S-145 — Workflow — Approve or reject a pending step | S-145.1: NOT COVERED<br />S-145.2: NOT COVERED<br />S-145.3: NOT COVERED<br />S-145.4: NOT COVERED<br />S-145.5: NOT COVERED | NOT COVERED |
| S-160 — Commit plugin — Generate a commit with the deterministic journey LLM | S-160.1: NOT RUN<br />S-160.2: NOT RUN<br />S-160.3: NOT RUN<br />S-160.4: NOT RUN | NOT RUN |
| S-181 — Installer — choose a channel and seal an install request | S-181.1: NOT RUN<br />S-181.2: NOT RUN<br />S-181.3: NOT RUN<br />S-181.4: NOT RUN<br />S-181.5: NOT RUN<br />S-181.6: NOT RUN | NOT RUN |
| S-185 — Workflow — submit and inspect a raw background job | S-185.1: NOT RUN<br />S-185.2: NOT RUN<br />S-185.3: NOT RUN<br />S-185.4: NOT RUN<br />S-185.5: NOT RUN | NOT RUN |
| S-187 — Install — select and register a local project | S-187.1: NOT RUN<br />S-187.2: NOT RUN<br />S-187.3: NOT RUN<br />S-187.4: NOT RUN<br />S-187.5: NOT RUN<br />S-187.6: NOT RUN<br />S-187.7: NOT RUN<br />S-187.8: NOT RUN<br />S-187.9: NOT RUN<br />S-187.10: NOT RUN<br />S-187.11: NOT RUN<br />S-187.12: NOT RUN | NOT RUN |
| S-191 — Analytics — persist and query local event data | S-191.1: NOT RUN<br />S-191.2: NOT RUN<br />S-191.3: NOT RUN<br />S-191.7: NOT RUN | NOT RUN |
| S-211 — Optional adapters — expose backend failures to callers and operators | S-211.1: NOT COVERED<br />S-211.2: NOT COVERED<br />S-211.3: NOT RUN<br />S-211.4: NOT RUN<br />S-211.5: NOT RUN<br />S-211.6: NOT RUN<br />S-211.7: NOT RUN | NOT COVERED |
| S-215 — Plugin execution — required prompt input is actionable | S-215.1: NOT RUN | NOT RUN |
| S-222 — Secured install — diagnose an internal bootstrap contract failure | S-222.1: NOT RUN<br />S-222.2: NOT COVERED<br />S-222.3: NOT RUN<br />S-222.4: NOT RUN<br />S-222.5: NOT RUN<br />S-222.6: NOT COVERED<br />S-222.7: NOT RUN<br />S-222.8: NOT RUN<br />S-222.9: NOT RUN<br />S-222.10: NOT COVERED<br />S-222.11: NOT RUN<br />S-222.12: NOT RUN<br />S-222.13: NOT RUN | NOT COVERED |
| S-224 — Install — diagnose project registration failure after apply | S-224.1: NOT RUN<br />S-224.2: NOT RUN<br />S-224.3: NOT RUN | NOT RUN |
| S-225 — Marketplace doctor reports a real store integrity mismatch | S-225.1: NOT RUN | NOT RUN |
| S-226 — Project runtime — report unhealthy service health as a typed error | S-226.1: NOT RUN | NOT RUN |
| S-258 — Installed CLI help and actionable unknown-command hints | S-258.1: NOT RUN | NOT RUN |
| S-259 — Authentication — signed access token outside the current claim contract | S-259.1: NOT RUN | NOT RUN |
| S-260 — Platform runtime refuses an unsupported Node.js engine | S-260.1: NOT RUN<br />S-260.2: NOT RUN<br />S-260.3: NOT RUN<br />S-260.4: NOT RUN<br />S-260.5: NOT RUN | NOT RUN |
| S-262 — Journey batch runs on GitHub with retrievable evidence | S-262.1: NOT RUN<br />S-262.2: NOT RUN<br />S-262.3: NOT COVERED<br />S-262.4: NOT RUN<br />S-262.5: NOT COVERED<br />S-262.6: NOT RUN | NOT COVERED |
| S-267 — Kubernetes — render the secured default Helm topology | S-267.1: NOT COVERED<br />S-267.2: NOT COVERED<br />S-267.3: NOT COVERED<br />S-267.4: NOT COVERED<br />S-267.5: NOT COVERED | NOT COVERED |
| S-268 — Marketplace — resolve identities through ordered trusted sources | S-268.1: NOT RUN<br />S-268.2: NOT RUN<br />S-268.3: NOT RUN<br />S-268.4: NOT RUN<br />S-268.5: NOT RUN<br />S-268.6: NOT RUN<br />S-268.7: NOT RUN<br />S-268.8: NOT RUN<br />S-268.9: NOT RUN<br />S-268.13: NOT COVERED<br />S-268.14: NOT RUN<br />S-268.10: NOT RUN<br />S-268.11: NOT RUN<br />S-268.12: NOT RUN | NOT COVERED |
| S-272 — Secured mode — preserve built-in adapter state across restart | S-272.1: NOT COVERED | NOT COVERED |
| S-273 — Secured Studio — open the dashboard without registered projects | S-273.1: NOT COVERED | NOT COVERED |

<!-- generated-case-coverage:end -->
