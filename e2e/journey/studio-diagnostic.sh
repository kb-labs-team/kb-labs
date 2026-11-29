#!/usr/bin/env bash
set -euo pipefail

usage() {
  echo "usage: studio-diagnostic.sh prepare-product <product-root> <product-sha> <harness-root> <harness-sha> | run-side <product-root> <product-sha> <harness-root> <harness-sha> <runner-image-id> <producer-artifact> <output-dir>" >&2
  exit 2
}

verify_commit() {
  local root="$1" expected="$2" actual
  [[ "$expected" =~ ^[0-9a-f]{40}$ ]] || { echo "expected full lowercase SHA" >&2; return 2; }
  actual="$(git -C "$root" rev-parse --verify 'HEAD^{commit}')"
  [[ "$actual" == "$expected" ]] || { echo "checkout SHA mismatch" >&2; return 1; }
  if [[ "${3:-strict}" == strict ]]; then
    git -C "$root" diff --quiet HEAD -- || { echo "checkout has modified tracked files" >&2; return 1; }
  fi
}

prepare_product() {
  local product_root="$1" product_sha="$2" harness_root="$3" harness_sha="$4"
  verify_commit "$product_root" "$product_sha"
  verify_commit "$harness_root" "$harness_sha"
  mkdir -p "$product_root/.journey/diagnostic-batch"
  (
    cd "$product_root"
    BATCH_SELECTION=area:studio \
    KB_DEVKIT_BASE_REF=origin/master...HEAD \
      bash e2e/journey/batch.sh prepare "$product_root/.journey/diagnostic-batch" master
  )
  python3 "$harness_root/e2e/journey/batch_summary.py" verify-run \
    "$product_root/.journey/diagnostic-batch/shared/run.json" "$product_sha"
  python3 "$harness_root/e2e/journey/batch_summary.py" verify-candidate \
    "$product_root/.journey/diagnostic-batch/shared/batch-metadata.json" \
    "$product_root/.journey/diagnostic-batch/shared/build-candidate.tar"
  python3 "$harness_root/e2e/journey/diagnostic_product_manifest.py" \
    --root "$product_root" \
    --product-sha "$product_sha" \
    --container-root /opt/kb-product \
    --candidate-archive "$product_root/.journey/diagnostic-batch/shared/build-candidate.tar" \
    --batch-metadata "$product_root/.journey/diagnostic-batch/shared/batch-metadata.json" \
    --output "$product_root/.journey/diagnostic-product-manifest.json"
}

run_side() {
  local product_root="$1" product_sha="$2" harness_root="$3" harness_sha="$4"
  local runner_image="$5" producer_root="$6" output="$7"
  local shared="$producer_root/shared" archive cases run_status actual_image
  # prepare_product already emitted a manifest that binds every accepted
  # generated tracked file to the exact-SHA candidate archive.
  verify_commit "$product_root" "$product_sha" allow-archive-bound-files
  verify_commit "$harness_root" "$harness_sha"
  [[ "$runner_image" =~ ^sha256:[0-9a-f]{64}$ ]] || { echo "runner image must be a sha256 image ID" >&2; return 2; }
  [[ -s "$shared/run.json" && -s "$shared/batch-metadata.json" && -s "$shared/build-candidate.tar" ]] || {
    echo "harness producer artifact is incomplete" >&2; return 1;
  }
  python3 "$harness_root/e2e/journey/batch_summary.py" verify-run "$shared/run.json" "$harness_sha"
  python3 "$harness_root/e2e/journey/batch_summary.py" verify-candidate \
    "$shared/batch-metadata.json" "$shared/build-candidate.tar"
  archive="$shared/build-candidate.tar"
  [[ -s "$shared/studio-claims.txt" && -s "$shared/studio-selection-plan.json" ]] || {
    echo "producer Studio claim selection is missing" >&2; return 1;
  }
  [[ -s "$product_root/.journey/diagnostic-product-manifest.json" ]] || {
    echo "product kit manifest is missing" >&2; return 1;
  }
  python3 "$harness_root/e2e/journey/batch_summary.py" verify-run \
    "$product_root/.journey/diagnostic-batch/shared/run.json" "$product_sha"
  python3 "$harness_root/e2e/journey/batch_summary.py" verify-candidate \
    "$product_root/.journey/diagnostic-batch/shared/batch-metadata.json" \
    "$product_root/.journey/diagnostic-batch/shared/build-candidate.tar"
  cases="$(cat "$shared/studio-claims.txt")"
  [[ -n "$cases" ]] || { echo "harness selected no local Studio claims" >&2; return 1; }
  mkdir -p "$harness_root/.journey/reports"
  rm -rf "$harness_root/.journey/reports/diagnostic-raw" \
    "$harness_root/.journey/reports/diagnostic-runner-images.tsv"
  set +e
  (
    cd "$harness_root"
    COMPOSE_PROJECT_NAME="kb-studio-diagnostic-${product_sha:0:8}" \
    KB_JOURNEY_NETWORK="kb-studio-diagnostic-${product_sha:0:8}" \
    KB_JOURNEY_CASES="$cases" \
    KB_JOURNEY_SELECTION_PLAN_FILE="$shared/studio-selection-plan.json" \
    KB_JOURNEY_SELECTION_MODE=local \
    KB_JOURNEY_DIAGNOSTIC_PRODUCT_SOURCE="$product_root" \
    KB_JOURNEY_EXPECTED_PRODUCT_SHA="$product_sha" \
    KB_JOURNEY_EXPECTED_HARNESS_SHA="$harness_sha" \
    KB_JOURNEY_DIAGNOSTIC_RUNNER_IMAGE="$runner_image" \
    KB_JOURNEY_REPORT_SOURCE="$harness_root/.journey/reports" \
    KB_JOURNEY_HARNESS_SOURCE="$harness_root" \
    bash e2e/journey/run.sh --no-build
  )
  run_status=$?
  set -e
  actual_image="$(cat "$harness_root/.journey/reports/diagnostic-runner-images.tsv" 2>/dev/null | cut -f2 | sort -u | head -n1 || true)"
  rm -rf "$output"
  mkdir -p "$output"
  local report_dir="$harness_root/.journey/reports/diagnostic-raw"
  for phase in studio-empty-project studio-empty-plugin-attachments studio-empty-project-b-history studio-late-suite; do
    for file in "$phase.playwright.json" "$phase.meta.json" "$phase.pre-proof.json" "$phase.post-proof.json"; do
      [[ ! -f "$report_dir/$file" ]] || cp "$report_dir/$file" "$output/"
    done
  done
  for file in diagnostic-runner-images.tsv; do
    [[ ! -f "$harness_root/.journey/reports/$file" ]] || cp "$harness_root/.journey/reports/$file" "$output/"
  done
  cp "$product_root/.journey/diagnostic-product-manifest.json" "$output/product-manifest.json"
  cp "$shared/studio-selection-plan.json" "$output/studio-selection-plan.json"
  python3 - "$product_root/.journey/diagnostic-batch/shared/batch-metadata.json" \
    "$product_root/.journey/diagnostic-product-manifest.json" "$product_sha" "$output/producer-proof.json" <<'PY'
import hashlib, json, sys
from pathlib import Path

metadata_path = Path(sys.argv[1])
manifest_path = Path(sys.argv[2])
product_sha = sys.argv[3]
output = Path(sys.argv[4])
metadata = json.loads(metadata_path.read_text(encoding="utf-8"))
manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
proof = {
    "schema": "kb.journey-producer-proof/v1",
    "productSha": product_sha,
    "result": metadata.get("result"),
    "scope": "studio-diagnostic",
    "genericUnitSuite": "SKIPPED_PARTIAL_BATCH",
    "candidateArchiveSha256": metadata.get("candidateArchiveSha256"),
    "batchMetadataSha256": hashlib.sha256(metadata_path.read_bytes()).hexdigest(),
}
if metadata.get("commit") != product_sha or proof != manifest.get("producerProof"):
    raise SystemExit("exact product producer metadata does not match its manifest proof")
target = output
target.write_text(json.dumps(proof, sort_keys=True, separators=(",", ":")) + "\n", encoding="utf-8")
target.chmod(0o600)
PY
  chmod 600 "$output"/*
  python3 - "$product_root" "$product_sha" "$harness_sha" "$runner_image" "$actual_image" \
    "$run_status" "$product_root/.journey/diagnostic-product-manifest.json" "$shared/studio-selection-plan.json" "$output" <<'PY'
import hashlib, json, sys
from pathlib import Path

product_root, product_sha, harness_sha, image_id, actual_image, run_status, manifest_path, selection_path, output = sys.argv[1:]
manifest = json.loads(Path(manifest_path).read_text(encoding="utf-8"))
evidence = {}
for path in sorted(Path(output).iterdir()):
    if path.is_file():
        evidence[path.name] = hashlib.sha256(path.read_bytes()).hexdigest()
metadata = {
    "schema": "kb.journey-studio-side/v1",
    "productSha": product_sha,
    "harnessSha": harness_sha,
    "runnerImageId": image_id,
    "actualRunnerImageId": actual_image,
    "productArchiveSha256": manifest["candidateArchiveSha256"],
    "productArchiveFileCount": len(manifest["archiveFiles"]),
    "productManifestSha256": hashlib.sha256(Path(manifest_path).read_bytes()).hexdigest(),
    "studioSelectionSha256": hashlib.sha256(Path(selection_path).read_bytes()).hexdigest(),
    "runExitCode": int(run_status),
    "evidenceDigests": evidence,
}
target = Path(output) / "provenance.json"
target.write_text(json.dumps(metadata, sort_keys=True, separators=(",", ":")) + "\n", encoding="utf-8")
target.chmod(0o600)
PY
  return "$run_status"
}

case "${1:-}" in
  prepare-product)
    [[ "$#" == 5 ]] || usage
    shift
    prepare_product "$@"
    ;;
  run-side)
    [[ "$#" == 8 ]] || usage
    shift
    run_side "$@"
    ;;
  *) usage ;;
esac
