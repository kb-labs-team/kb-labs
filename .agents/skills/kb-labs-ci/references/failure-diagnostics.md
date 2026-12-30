# Investigate a failed Actions run

Start with the exact run ID, event and tested revision. Use the CI evidence summary where the run has published one. It groups failed jobs with the same fingerprint and records the failed step, a log excerpt and whether tests started. This often distinguishes a platform bootstrap failure from a failed assertion before you open a service log.

To download one specific evidence artifact, set `run_id` to the failed Actions run ID. For example, from a checkout of KB Labs:

```bash
run_id=46843967445
evidence_dir=$(mktemp -d)
gh run download "$run_id" --repo kb-labs-team/kb-labs \
  --name "ci-evidence-$run_id" --dir "$evidence_dir"
jq '.incidents[] | {fingerprint, failedStep, evidence, jobs}' "$evidence_dir/ci-evidence.json"
```

If evidence is missing or inconclusive, inspect the failed job's log. For a Docker startup failure, download that zone's diagnostics and look at `platform-bootstrap.log`, the affected service's log under `project-kb-dir/logs/tmp/`, and the rendered runtime configuration if available. A downstream service can have no log because its prerequisite failed before it started. Keep config and log excerpts secret-free when reporting.

An authorized full E2E run evaluates a commit SHA via `e2e-platform.yml` (or by adding the `full-ci` label to the PR):

```bash
gh workflow run e2e-platform.yml --repo kb-labs-team/kb-labs -f checkout-ref=<40-char-sha>
```
