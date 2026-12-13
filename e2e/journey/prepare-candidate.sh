#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"
python3 "$ROOT/e2e/journey/native_source_clean.py" --root "$ROOT"
source "$ROOT/e2e/compose-owner.sh"
source "$ROOT/e2e/journey/candidate-services.sh"
source "$ROOT/e2e/journey/phase-timing.sh"
source "$ROOT/e2e/journey/prepare-candidate-indexes.sh"
journey_compose_init "$ROOT"
trap journey_compose_cleanup EXIT
OUT="$ROOT/.journey"
PACKAGES="$ROOT/e2e/packages"
TAG="journey-candidate"
TARGET="$OUT/release/$TAG"
COMMIT="$(git -C "$ROOT" rev-parse HEAD)"

journey_phase_start "check-frozen-lockfile"
(
  cd "$ROOT"
  bash "$ROOT/e2e/scripts/check-frozen-lockfile.sh"
)
journey_phase_end

journey_phase_start "build-pack-extras"
node "$ROOT/e2e/scripts/build-pack-extras.mjs" "$ROOT"
journey_phase_end

journey_phase_start "validate-workspace-package-outputs"
node "$ROOT/e2e/platform/validate-package-outputs.mjs" --build-outputs "$ROOT"
journey_phase_end

journey_phase_start "stage-runner-inputs"
bash "$ROOT/e2e/journey/stage-runner-inputs.sh"
journey_phase_end

mkdir -p "$PACKAGES" "$TARGET"
journey_phase_start "stage-release-package-manifest"
node "$ROOT/e2e/platform/release-index-package-stage.mjs" --packages-dir "$PACKAGES" --output-dir "$TARGET"
journey_phase_end
rm -rf "$TARGET"
mkdir -p "$TARGET"
journey_phase_start "prepare-candidate-packages"
if [[ "${KB_JOURNEY_PACKAGES_READY:-0}" == "1" ]]; then
  echo "Package cache: candidate tarballs restored; validating before reuse."
else
  echo "Package cache: no candidate tarballs restored; repacking."
fi
"$ROOT/e2e/journey/prepare-candidate-packages.sh" "$ROOT" "$PACKAGES" "${KB_JOURNEY_PACKAGES_READY:-0}"
journey_phase_end

# The sealer is a host tool; distributable binaries come from GoReleaser.
journey_phase_start "build-release-index-sealer"
(cd "$ROOT/tools/kb-create" && CGO_ENABLED=0 go build -trimpath -ldflags '-s -w' -o "$OUT/kb-create-release-index" ./v2/cmd/kb-create-release-index)
journey_phase_end
BINARY_VERSION="$(node -p "require('$ROOT/core/runtime/package.json').version")"
journey_phase_start "prepare-candidate-binary-manifest"
bash "$ROOT/scripts/prepare-candidate-binaries.sh" build "$BINARY_VERSION" \
  --artifacts "$ROOT/dist/artifacts.json" \
  --checksums "$ROOT/dist/checksums.txt" \
  --repository kb-labs-team/kb-labs \
  --release-tag "$TAG" \
  --version "$BINARY_VERSION" \
  --asset-base-url "${KB_JOURNEY_BINARY_BASE_URL:-http://origin:8080/journey-candidate}" \
  --output "$TARGET/binary-manifest.json"
journey_phase_end
journey_phase_start "stage-candidate-binaries"
node "$ROOT/e2e/platform/stage-release-binaries.mjs" "$ROOT/dist/artifacts.json" "$TARGET"
node --input-type=module -e 'import { verifyManifestBinaryFiles, verifyNativeBinaryVersion } from "./e2e/platform/binary-manifest-map.mjs"; verifyManifestBinaryFiles(process.argv[1]); verifyNativeBinaryVersion(process.argv[1]);' "$TARGET/binary-manifest.json"
journey_phase_end

journey_phase_start "prepare-provisional-release-indexes"
journey_prepare_candidate_indexes "$ROOT" "$PACKAGES" "$OUT" "$TARGET" "$BINARY_VERSION" "$COMMIT"
journey_phase_end

journey_phase_start "build-versioned-journey-binaries"
node "$ROOT/e2e/journey/prepare-versioned-binaries.mjs" \
  --versions "$TARGET/journey-binary-target-versions.json" \
  --output "$TARGET" \
  --asset-base-url "${KB_JOURNEY_BINARY_BASE_URL:-http://origin:8080/journey-candidate}" \
  --commit "$COMMIT" \
  --base-version "$BINARY_VERSION"
BINARY_FILES=()
while IFS= read -r filename; do BINARY_FILES+=("$filename"); done < <(node --input-type=module -e 'import { binaryPathsForChecksums } from "./e2e/platform/binary-manifest-map.mjs"; for (const path of binaryPathsForChecksums(process.argv[1], process.argv[2])) console.log(path)' "$TARGET/binary-manifest.json" "$TARGET/binary-manifest-map.json")
journey_phase_end

journey_phase_start "seal-versioned-release-indexes"
journey_prepare_candidate_indexes "$ROOT" "$PACKAGES" "$OUT" "$TARGET" "$BINARY_VERSION" "$COMMIT"
journey_phase_end

# kb-create applies the configured binary source to the final two URL path
# segments. The static origin serves from .journey/release, so stage aliases
# for versioned assets at /<version>/<filename> as well as the canonical
# /journey-candidate/binaries/<version>/<filename> paths in the index.
journey_phase_start "stage-versioned-origin-assets"
node "$ROOT/e2e/journey/stage-versioned-origin-assets.mjs" "$TARGET" "$OUT/release"
journey_phase_end

# Keep only the exact package fixture needed to replay a prepared-candidate
# failure. The workflow uploads this directory on failure with short retention.
if [[ -n "${BATCH_PRODUCER_OUTPUT:-}" ]]; then
  journey_phase_start "stage-failure-candidate-fixture"
  if ! node "$ROOT/e2e/journey/stage-candidate-fixture.mjs" \
    "$TARGET/release-index.json" "$PACKAGES" \
    "$BATCH_PRODUCER_OUTPUT/candidate-fixture"; then
    echo "Could not stage optional candidate failure fixture; continuing candidate validation." >&2
  fi
  journey_phase_end
fi

# Install the real candidate graph through kb-create's staging and package
# installer, then run the same built-entrypoint checker used by S-054.16.
RUNTIME_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/kb-candidate-runtime-root.XXXXXX")"
LIFECYCLE_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/kb-marketplace-lifecycle-root.XXXXXX")"
cleanup() {
  local status=$?
  trap - EXIT
  if ! rm -rf "$LIFECYCLE_ROOT"; then
    echo "Could not remove Marketplace lifecycle temp root $LIFECYCLE_ROOT." >&2
    (( status != 0 )) || status=1
  fi
  if ! rm -rf "$RUNTIME_ROOT"; then
    echo "Could not remove candidate runtime temp root $RUNTIME_ROOT." >&2
    (( status != 0 )) || status=1
  fi
  if ! journey_compose_cleanup; then
    echo "Could not remove journey Compose overlay temp state." >&2
    status=1
  fi
  exit "$status"
}
trap cleanup EXIT
journey_start_registry
journey_phase_start "install-candidate-runtime"
RUNTIME_CONTENT_ROOT="$(journey_install_candidate_runtime "$TARGET/release-index.json" "$PACKAGES" "$RUNTIME_ROOT")"
journey_phase_end
journey_phase_start "install-marketplace-lifecycle-runtime"
LIFECYCLE_CONTENT_ROOT="$(journey_install_candidate_runtime "$TARGET/release-index.json" "$PACKAGES" "$LIFECYCLE_ROOT")"
journey_phase_end
journey_phase_start "marketplace-bootstrap-lifecycle"
if [[ -n "${BATCH_PRODUCER_OUTPUT:-}" ]]; then
  if [[ "$BATCH_PRODUCER_OUTPUT" = /* ]]; then
    LIFECYCLE_DIAGNOSTICS_DIR="$BATCH_PRODUCER_OUTPUT/marketplace-bootstrap-replay"
  else
    LIFECYCLE_DIAGNOSTICS_DIR="$ROOT/$BATCH_PRODUCER_OUTPUT/marketplace-bootstrap-replay"
  fi
else
  LIFECYCLE_DIAGNOSTICS_DIR="$OUT/marketplace-bootstrap-replay"
fi
(
  cd "$ROOT/tools/kb-create"
  # Each bootstrap or package-manager command gets a 12-minute fail-fast
  # budget; Go's default 10-minute test timeout is below that limit. The
  # 30-minute aggregate cap can still end a stage mid-operation; best-effort
  # start records can identify the last stage or command without a completion.
  KB_MARKETPLACE_CANDIDATE_DIR="$TARGET" \
  KB_MARKETPLACE_PACKAGES_DIR="$PACKAGES" \
  KB_MARKETPLACE_LIFECYCLE_ROOT="$LIFECYCLE_ROOT" \
  KB_MARKETPLACE_LIFECYCLE_CONTENT_ROOT="$LIFECYCLE_CONTENT_ROOT" \
  KB_MARKETPLACE_LIFECYCLE_DIAGNOSTICS_DIR="$LIFECYCLE_DIAGNOSTICS_DIR" \
  KB_MARKETPLACE_SHARED_REGISTRY_URL="$JOURNEY_REGISTRY_HOST_URL" \
    go test ./v2/marketplace -run '^TestMarketplaceBootstrapUsesPreparedCandidateLifecycle$' -count=1 -v -timeout 30m
)
journey_phase_end
journey_phase_start "verify-sdk-runtime-imports"
node "$ROOT/e2e/journey/sdk_runtime_import_check.mjs" "$RUNTIME_CONTENT_ROOT"
journey_phase_end

journey_phase_start "write-candidate-checksums"
(
  cd "$TARGET"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "${BINARY_FILES[@]}" release-index.json release-index-update.json release-index-update-jump.json release-index-update-minor.json release-index-update-failed-host.json release-index-update-healthy-host.json release-index-update-bad-checksum.json release-index-update-config-failure.json release-index-update-doctor-failure.json release-index-canary.json > checksums.txt
  else
    shasum -a 256 "${BINARY_FILES[@]}" release-index.json release-index-update.json release-index-update-jump.json release-index-update-minor.json release-index-update-failed-host.json release-index-update-healthy-host.json release-index-update-bad-checksum.json release-index-update-config-failure.json release-index-update-doctor-failure.json release-index-canary.json > checksums.txt
  fi
)
journey_phase_end
SOURCE_COMMIT="${SOURCE_REVISION:-$(git -C "$ROOT" rev-parse HEAD)}"
SOURCE_TREE="$(git -C "$ROOT" rev-parse "${SOURCE_COMMIT}^{tree}")"
journey_phase_start "write-candidate-provenance-manifest"
python3 "$ROOT/e2e/journey/candidate_provenance.py" create \
  --root "$ROOT" --source-commit "$SOURCE_COMMIT" --source-tree "$SOURCE_TREE"
journey_phase_end
echo "Prepared $TARGET"
