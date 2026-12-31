#!/usr/bin/env bash
set -euo pipefail

required() {
  local name="$1"
  if [[ -z "${!name:-}" ]]; then
    printf 'Missing required release candidate input: %s\n' "$name" >&2
    exit 2
  fi
}

for name in CANDIDATE_ID COMMIT_SHA FLOW CHANNEL SOURCE_REVISION GATE_POLICY GATE_RESULT RUN_ID ARTIFACTS_DIR BUNDLE_DIR RELEASE_INDEX_PATH BINARY_MANIFEST_PATH BINARIES_DIR PROVENANCE_MANIFEST_PATH; do
  required "$name"
done
if [[ "$FLOW" == platform ]]; then
  for name in MARKETPLACE_ARTIFACTS_DIR MARKETPLACE_CANDIDATE_ID MARKETPLACE_COMMIT_SHA MARKETPLACE_RUN_ID MARKETPLACE_PLATFORM_VERSION; do
    required "$name"
  done
fi
if [[ "${RELEASE_PREFLIGHT_COVERAGE:-}" != shared ]]; then
  printf 'RELEASE_PREFLIGHT_COVERAGE must be shared when invoking candidate post-build.\n' >&2
  exit 2
fi

mkdir -p "$(dirname "$PROVENANCE_MANIFEST_PATH")" "$(dirname "$RELEASE_INDEX_PATH")"
packages_dir="$(cd "$ARTIFACTS_DIR" && pwd -P)"
go -C tools/kb-create run ./v2/cmd/kb-create-release-index provenance \
  "$packages_dir" "$SOURCE_REVISION" \
  < "$ARTIFACTS_DIR/manifest.json" > "$PROVENANCE_MANIFEST_PATH"

config_json="$(node --input-type=module -e '
  import { readPlatformReleaseConfig } from "./tools/kb-create/scripts/platform-release-config.mjs";
  process.stdout.write(JSON.stringify(readPlatformReleaseConfig("./tools/kb-create/config/platform-release.jsonc")));
')"
platform_members="$(node -e 'const d=JSON.parse(require("node:fs").readFileSync(0,"utf8")); process.stdout.write(d.platformMembers.join(","));' <<< "$config_json")"
platform_requires="$(node -e 'const d=JSON.parse(require("node:fs").readFileSync(0,"utf8")); process.stdout.write(d.platformRequires.join(","));' <<< "$config_json")"
platform_adapters="$(node -e 'const d=JSON.parse(require("node:fs").readFileSync(0,"utf8")); process.stdout.write(JSON.stringify(d.adapters));' <<< "$config_json")"
platform_adapter_options="$(node -e 'const d=JSON.parse(require("node:fs").readFileSync(0,"utf8")); process.stdout.write(JSON.stringify(d.adapterOptions));' <<< "$config_json")"
release_config_args=()
marketplace_index_args=()
if [[ "$FLOW" == platform ]]; then
  release_config_args=(--release-config tools/kb-create/config/platform-release.jsonc)
  marketplace_index_args=(
    --marketplace-artifacts-dir "$MARKETPLACE_ARTIFACTS_DIR"
    --marketplace-candidate-id "$MARKETPLACE_CANDIDATE_ID"
    --marketplace-commit-sha "$MARKETPLACE_COMMIT_SHA"
    --marketplace-run-id "$MARKETPLACE_RUN_ID"
    --marketplace-platform-version "$MARKETPLACE_PLATFORM_VERSION"
  )
fi

registry_args=()
if [[ "$FLOW" == platform && "$CHANNEL" == canary ]]; then
  canary_registry="$(node --input-type=module -e '
    import { platformFlowPolicies } from "./plugins/release/src/core/platform-flow-policy.mjs";
    process.stdout.write(platformFlowPolicies.platform.deliveryTargets.canary.registry ?? "");
  ')"
  if [[ -n "$canary_registry" ]]; then
    registry_args=(--registry "$canary_registry" --marketplace-source-url "$canary_registry" --marketplace-source-mode override-npm)
  fi
fi

min_launcher_args=()
if [[ -n "${MIN_LAUNCHER_VERSION:-}" ]]; then
  min_launcher_args=(--min-launcher-version "$MIN_LAUNCHER_VERSION")
fi

node tools/kb-create/scripts/prepare-release-index.mjs \
  --flow "$FLOW" \
  --channel "$CHANNEL" \
  --artifacts-dir "$ARTIFACTS_DIR" \
  --provenance-manifest "$PROVENANCE_MANIFEST_PATH" \
  --binary-manifest "$BINARY_MANIFEST_PATH" \
  --platform-member-packages "$platform_members" \
  --platform-requires "$platform_requires" \
  --platform-adapter-config "$platform_adapters" \
  --platform-adapter-options "$platform_adapter_options" \
  ${min_launcher_args[@]+"${min_launcher_args[@]}"} \
  ${registry_args[@]+"${registry_args[@]}"} \
  "${release_config_args[@]}" \
  "${marketplace_index_args[@]}" \
  --output "$RELEASE_INDEX_PATH" \
  --v3-output "$(dirname "$BUNDLE_DIR")/release-index.v3.json"

version="$(node --input-type=module -e '
  import { readFileSync } from "node:fs";
  const index = JSON.parse(readFileSync(process.env.RELEASE_INDEX_PATH, "utf8"));
  const platform = (index.platforms ?? []).find(artifact => artifact.id === "platform");
  if (!platform) throw new Error("sealed release index has no platform artifact");
  process.stdout.write(platform.version);
')"
if [[ -n "${EXPECTED_VERSION:-}" && "$version" != "$EXPECTED_VERSION" ]]; then
  printf 'Sealed platform version mismatch: %s != %s\n' "$version" "$EXPECTED_VERSION" >&2
  exit 1
fi

export VERSION="$version"
export MARKETPLACE_ARTIFACTS_DIR
export ARTIFACTS_DIR BUNDLE_DIR RELEASE_INDEX_PATH BINARY_MANIFEST_PATH BINARIES_DIR
export CANDIDATE_ID COMMIT_SHA FLOW CHANNEL GATE_POLICY GATE_RESULT RUN_ID
node plugins/release/scripts/create-candidate-bundle.mjs

# Emit authenticated candidate-manifest.json as a sibling of BUNDLE_DIR so we
# never invalidate the sealed bundle's bundle.sha256 / bundleDigest.
# Detached .sig is emitted only in signed-v3 (Set+Set) mode; half-configured
# keys fail closed, and Unset+Unset emits frozen v2 compat warning with no .sig.
candidate_manifest_path="${CANDIDATE_MANIFEST_PATH:-$(dirname "$BUNDLE_DIR")/candidate-manifest.json}"
plan_args=()
if [[ -n "${PLAN_SHA256:-}" ]]; then
  plan_args+=(--plan-sha256 "$PLAN_SHA256")
elif [[ -n "${PLAN_PATH:-}" && -f "$PLAN_PATH" ]]; then
  plan_args+=(--plan-path "$PLAN_PATH")
elif [[ -f ".kb/release/plans/root/current/plan.json" ]]; then
  plan_args+=(--plan-path ".kb/release/plans/root/current/plan.json")
fi
node tools/release/candidate-manifest.mjs emit \
  --bundle-dir "$BUNDLE_DIR" \
  --output "$candidate_manifest_path" \
  --allow-unsigned \
  --candidate-id "$CANDIDATE_ID" \
  --commit-sha "$COMMIT_SHA" \
  --version "$VERSION" \
  --channel "$CHANNEL" \
  --repository "${GITHUB_REPOSITORY:-kb-labs-team/kb-labs}" \
  --workflow-run-id "$RUN_ID" \
  --workflow-run-attempt "${GITHUB_RUN_ATTEMPT:-1}" \
  --artifact-id "${PLATFORM_ARTIFACT_ID:-0}" \
  ${plan_args[@]+"${plan_args[@]}"}
