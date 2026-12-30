#!/usr/bin/env bash
# Local reproduction for the release build used by PR CI and candidate builds.
# Requires Node 24, pnpm dependencies already installed, and Go 1.26. Run:
#   bash scripts/release-build-preflight.sh platform canary "$(git rev-parse HEAD)" preflight
# Candidate workflow form:
#   bash scripts/release-build-preflight.sh <flow> <channel> <commit-sha> <candidate|preflight> [expected-version]
set -euo pipefail

if [[ $# -lt 4 || $# -gt 5 ]]; then
  echo 'Usage: bash scripts/release-build-preflight.sh <flow> <channel> <commit-sha> <candidate|preflight> [expected-version]' >&2
  exit 2
fi

flow="$1"
channel="$2"
commit_sha="$3"
mode="$4"
expected_version="${5:-}"
release_dist="${KBLABS_RELEASE_DIST:-dist}"

diagnostics_dir="${KBLABS_RELEASE_DIAGNOSTICS_DIR:-}"
diagnostics_dir_owned=false
diagnostics_step=0

cleanup_diagnostics() {
  local status=$?
  if ((status == 0)) && [[ "$diagnostics_dir_owned" == true ]]; then
    rm -rf -- "$diagnostics_dir"
  fi
}
trap cleanup_diagnostics EXIT

run_step() {
  local status=0
  if [[ -z "$diagnostics_dir" ]]; then
    diagnostics_dir="$(mktemp -d "${TMPDIR:-/tmp}/kb-release-build-diagnostics.XXXXXXXX")"
    diagnostics_dir_owned=true
  fi
  mkdir -p "$diagnostics_dir"
  chmod 700 "$diagnostics_dir"
  diagnostics_step=$((diagnostics_step + 1))
  local step_id
  printf -v step_id '%03d' "$diagnostics_step"
  local stdout_file="$diagnostics_dir/step-${step_id}-stdout.log"
  local stderr_file="$diagnostics_dir/step-${step_id}-stderr.log"
  (umask 077; "$@") >"$stdout_file" 2>"$stderr_file" || status=$?
  if ((status != 0)); then
    printf 'Release preflight command failed (exit %d):' "$status" >&2
    printf ' %q' "$@" >&2
    printf '\n' >&2
    printf '%s\n' "--- stdout tail ($stdout_file) ---" >&2
    tail -n 60 "$stdout_file" >&2
    printf '%s\n' "--- stderr tail ($stderr_file) ---" >&2
    tail -n 60 "$stderr_file" >&2
    return "$status"
  fi
}

if [[ "$mode" != candidate && "$mode" != preflight ]]; then
  echo "Unknown release build mode '$mode'; use candidate or preflight." >&2
  exit 2
fi
if [[ "$mode" == candidate && -z "$expected_version" ]]; then
  echo 'Candidate mode requires the expected release version.' >&2
  exit 2
fi
if [[ "$mode" == preflight && "$channel" != canary ]]; then
  echo 'Preflight mode requires the canary channel so package versions remain disposable.' >&2
  exit 2
fi
if [[ ! "$commit_sha" =~ ^[0-9a-fA-F]{9,40}$ ]]; then
  echo 'Commit SHA must contain 9 to 40 hexadecimal characters.' >&2
  exit 2
fi

packages="$(node scripts/resolve-workspace-cli-roots.mjs @kb-labs/cli-bin @kb-labs/release)"
test -n "$packages"
run_step ./tools/kb-devkit/kb-devkit run build --packages "$packages" --no-cache
run_step node --test \
  .kb/workflows/scripts/registry-tag-transition.test.mjs \
  .kb/workflows/scripts/promote-release-channel.test.mjs \
  tools/kb-create/scripts/platform-release-config.test.mjs

run_step node ./cli/bin/dist/bin.js release plan \
  --flow "$flow" --channel "$channel" --bump auto --json

run_step node --input-type=module - "$flow" "$channel" "$commit_sha" "$mode" <<'NODE'
import fs from 'node:fs';
import path from 'node:path';

const [flow, channel, commitSha, mode] = process.argv.slice(2);
const root = process.cwd();
const planPath = path.join(root, '.kb', 'release', 'plans', 'root', 'current', 'plan.json');
const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
if (plan.flow !== flow || plan.channel !== channel) {
  throw new Error(`regenerated release plan does not match requested flow/channel: ${plan.flow}/${plan.channel}`);
}

if (channel === 'canary') {
  const { rewriteCanaryPlanVersions } = await import('./scripts/release-preflight-version.mjs');
  rewriteCanaryPlanVersions(plan, commitSha, mode);
}

const packages = new Map();
const walk = directory => {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist') continue;
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) walk(target);
    else if (entry.name === 'package.json') {
      const manifest = JSON.parse(fs.readFileSync(target, 'utf8'));
      if (manifest.name) packages.set(manifest.name, path.dirname(target));
    }
  }
};
walk(root);
for (const item of plan.packages) {
  const packagePath = packages.get(item.name);
  if (!packagePath) throw new Error(`release plan package is absent from candidate workspace: ${item.name}`);
  item.path = packagePath;
}
fs.writeFileSync(planPath, `${JSON.stringify(plan, null, 2)}\n`);
NODE

if [[ "$mode" == candidate && "$channel" == stable ]]; then
  run_step env EXPECTED_VERSION="$expected_version" node --input-type=module <<'NODE'
import fs from 'node:fs';
import path from 'node:path';
const plan = JSON.parse(fs.readFileSync('.kb/release/plans/root/current/plan.json', 'utf8'));
const expected = process.env.EXPECTED_VERSION;
const mismatches = [];
for (const pkg of plan.packages) {
  const pkgJsonPath = path.join(pkg.path, 'package.json');
  const onDisk = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')).version;
  if (onDisk !== expected) mismatches.push(`${pkg.name}: ${onDisk} (expected ${expected})`);
}
if (mismatches.length > 0) {
  throw new Error(
    `stable candidate commit is not already versioned at ${expected} — release-prepare's ` +
    '"Bump versions"/"Commit and tag" steps should have applied this before dispatch:\n' +
    mismatches.join('\n'),
  );
}
console.log(`Verified ${plan.packages.length} package(s) already at ${expected}; skipping re-bump.`);
NODE
else
  run_step node ./cli/bin/dist/bin.js release version update \
    --flow "$flow" --channel "$channel" --json
fi

if [[ "$flow" == platform && "$channel" == canary ]]; then
  run_step node --input-type=module - "$commit_sha" "$mode" <<'NODE'
import fs from 'node:fs';
import { stampCanaryMarketplacePackageVersions } from './scripts/release-preflight-version.mjs';

const [commitSha, mode] = process.argv.slice(2);
const plan = JSON.parse(fs.readFileSync('.kb/release/plans/root/current/plan.json', 'utf8'));
const stamped = stampCanaryMarketplacePackageVersions({
  repoRoot: process.cwd(),
  commitSha,
  mode,
  platformPackages: new Set((plan.packages ?? []).map(item => item.name)),
});
console.log(`Stamped ${stamped.length} canary Marketplace package(s).`);
NODE
fi

marketplace_artifacts_dir="${MARKETPLACE_ARTIFACTS_DIR:-.kb/release/marketplace-artifacts}"
marketplace_platform_version=""
marketplace_candidate_id="${CANDIDATE_ID:-}"
marketplace_run_id="${RUN_ID:-}"
if [[ "$flow" == platform ]]; then
  marketplace_platform_version="${expected_version:-$(node -p 'require("./cli/bin/package.json").version')}"
  if [[ "$mode" == candidate ]]; then
    for name in CANDIDATE_ID RUN_ID; do
      if [[ -z "${!name:-}" ]]; then
        printf 'Platform candidate Marketplace staging requires %s.\n' "$name" >&2
        exit 2
      fi
    done
  else
    marketplace_candidate_id="preflight-${commit_sha:0:9}"
    marketplace_run_id=0
  fi
  platform_roots="$(node tools/kb-create/scripts/release-flow-roots.mjs platform)"
  marketplace_roots="$(node tools/kb-create/scripts/release-flow-roots.mjs marketplace)"
  test -n "$marketplace_roots"
  platform_build_dev_deps="$(node tools/kb-create/scripts/release-flow-roots.mjs platform --build-dev-deps)"
  build_packages="$(printf '%s\n' "$platform_roots" "$marketplace_roots" "$platform_build_dev_deps" \
    | tr ',' '\n' | sed '/^[[:space:]]*$/d' | sort -u | paste -sd, -)"
  test -n "$build_packages"
  run_step env NODE_ENV=production ./tools/kb-devkit/kb-devkit run build --packages "$build_packages" --no-cache
  export KBLABS_RELEASE_PREBUILT_PACKAGES="$build_packages"
else
  flow_build_dev_deps="$(node tools/kb-create/scripts/release-flow-roots.mjs "$flow" --build-dev-deps)"
  if [[ -n "$flow_build_dev_deps" ]]; then
    run_step env NODE_ENV=production ./tools/kb-devkit/kb-devkit run build --packages "$flow_build_dev_deps" --no-cache
  fi
fi

run_step node ./cli/bin/dist/bin.js release build run --flow "$flow" --json
run_step node ./cli/bin/dist/bin.js release artifact create --flow "$flow" --out-dir .kb/release/artifacts --json
if [[ "$flow" == platform ]]; then
  marketplace_source_args=()
  if [[ "$channel" == canary ]]; then
    canary_registry="$(node --input-type=module -e '
      import { platformFlowPolicies } from "./plugins/release/src/core/platform-flow-policy.mjs";
      process.stdout.write(platformFlowPolicies.platform.deliveryTargets.canary.registry ?? "");
    ')"
    if [[ -n "$canary_registry" ]]; then
      marketplace_source_args=(--marketplace-source-url "$canary_registry" --marketplace-source-mode override-npm)
    fi
  fi
  run_step node tools/kb-create/scripts/stage-marketplace-candidate.mjs \
    --artifacts-dir "$marketplace_artifacts_dir" \
    --platform-artifacts-dir .kb/release/artifacts \
    --candidate-id "$marketplace_candidate_id" \
    --commit-sha "$commit_sha" \
    --run-id "$marketplace_run_id" \
    --platform-version "$marketplace_platform_version" \
    ${marketplace_source_args[@]+"${marketplace_source_args[@]}"}
  if [[ ! -f "$marketplace_artifacts_dir/marketplace-release-manifest.json" || ! -f "$marketplace_artifacts_dir/manifest.json" ]]; then
    printf 'Platform release requires a verified Marketplace candidate artifact at %s.\n' "$marketplace_artifacts_dir" >&2
    exit 1
  fi
  binary_version="$expected_version"
  if [[ -z "$binary_version" ]]; then
    binary_version="$(node -p 'require("./cli/bin/package.json").version')"
  fi
  repository="${GITHUB_REPOSITORY:-$(node -p 'String(require("./package.json").repository).replace(/\.git$/, "")')}"
  run_step bash scripts/prepare-candidate-binaries.sh build "$binary_version" \
    --artifacts "$release_dist/artifacts.json" \
    --checksums "$release_dist/checksums.txt" \
    --repository "$repository" \
    --release-tag "v${binary_version}-binaries" \
    --version "$binary_version" \
    --output .kb/release/binary-manifest.json
  run_step env KBLABS_RELEASE_DIST="$release_dist" node --test scripts/release-binary-manifest.preflight.mjs
  run_step env KBLABS_RELEASE_DIST="$release_dist" node --test tools/kb-create/scripts/prepare-binary-manifest.preflight.mjs
  short_commit="${commit_sha:0:9}"
  if [[ "$mode" == candidate ]]; then
    for name in CANDIDATE_ID RUN_ID GATE_POLICY GATE_RESULT; do
      if [[ -z "${!name:-}" ]]; then
        printf 'Candidate mode requires resolved workflow input %s.\n' "$name" >&2
        exit 2
      fi
    done
    candidate_id="$CANDIDATE_ID"
    run_id="$RUN_ID"
    gate_policy="$GATE_POLICY"
    gate_result="$GATE_RESULT"
    gate_run_id="${GATE_RUN_ID:-}"
  else
    gate_metadata_file="$diagnostics_dir/candidate-gate.env"
    GITHUB_OUTPUT="$gate_metadata_file" node .kb/workflows/scripts/resolve-candidate-gate.mjs --flow "$flow" --channel "$channel" >/dev/null
    gate_policy="$(awk -F= '$1 == "policy" { print $2 }' "$gate_metadata_file")"
    candidate_id="preflight-$short_commit"
    run_id="$candidate_id"
    gate_result=skipped
    gate_run_id=
  fi
  run_step env \
    RELEASE_PREFLIGHT_COVERAGE=shared \
    CANDIDATE_ID="$candidate_id" \
    COMMIT_SHA="$commit_sha" \
    FLOW="$flow" \
    CHANNEL="$channel" \
    SOURCE_REVISION="$commit_sha" \
    EXPECTED_VERSION="$expected_version" \
    GATE_POLICY="$gate_policy" \
    GATE_RESULT="$gate_result" \
    GATE_RUN_ID="$gate_run_id" \
    RUN_ID="$run_id" \
    ARTIFACTS_DIR=.kb/release/artifacts \
    MARKETPLACE_ARTIFACTS_DIR="$marketplace_artifacts_dir" \
    MARKETPLACE_CANDIDATE_ID="$marketplace_candidate_id" \
    MARKETPLACE_COMMIT_SHA="$commit_sha" \
    MARKETPLACE_RUN_ID="$marketplace_run_id" \
    MARKETPLACE_PLATFORM_VERSION="$marketplace_platform_version" \
    PROVENANCE_MANIFEST_PATH=.kb/release/provenance.json \
    RELEASE_INDEX_PATH=.kb/release/release-index.json \
    BINARY_MANIFEST_PATH=.kb/release/binary-manifest.json \
    BUNDLE_DIR=.kb/release/bundle \
    BINARIES_DIR="$release_dist" \
    bash scripts/release-candidate-post-build.sh
  bundle_digest="$(node --input-type=module -e 'import { readFileSync } from "node:fs"; process.stdout.write(JSON.parse(readFileSync(".kb/release/bundle/provenance.json", "utf8")).bundleDigest);')"
  if [[ -z "$bundle_digest" ]]; then
    printf 'Candidate bundle provenance did not contain a trusted digest.\n' >&2
    exit 1
  fi
  printf 'Trusted candidate bundle digest: %s\n' "$bundle_digest"
  version="$expected_version"
  if [[ -z "$version" ]]; then
    version="$(node --input-type=module -e 'import { readFileSync } from "node:fs"; const index = JSON.parse(readFileSync(".kb/release/release-index.json", "utf8")); const platform = index.platforms.find(artifact => artifact.id === "platform"); if (!platform) throw new Error("Sealed release index has no platform artifact"); process.stdout.write(platform.version);')"
  fi
  run_step node ./cli/bin/dist/bin.js release artifact publish \
    --flow "$flow" \
    --bundle-dir .kb/release/bundle \
    --expected-digest "$bundle_digest" \
    --candidate-id "$candidate_id" \
    --commit "$commit_sha" \
    --version "$version" \
    --target local --json --dry-run
fi
