#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"
if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "Native release Journey currently requires macOS; refusing to run another OS lane." >&2
  exit 2
fi

source "$ROOT/e2e/compose-owner.sh"
source "$ROOT/e2e/journey/candidate-services.sh"
source "$ROOT/e2e/journey/native-env.sh"

native_root=""
mock_port_file=""
mock_pid=""
native_launcher_pid=""
services_started=0

cleanup() {
  local status=$? safe_to_remove=1
  trap - EXIT INT TERM
  if [[ -n "$native_launcher_pid" ]] && kill -0 "$native_launcher_pid" 2>/dev/null; then
    kill -TERM "$native_launcher_pid" 2>/dev/null || status=1
    wait "$native_launcher_pid" 2>/dev/null || true
    native_launcher_pid=""
  fi
  if [[ -n "$mock_pid" ]] && kill -0 "$mock_pid" 2>/dev/null; then
    kill "$mock_pid" 2>/dev/null || status=1
    wait "$mock_pid" 2>/dev/null || true
  fi
  if [[ -n "$native_root" && -e "$native_root/.native-runner-processes-remain" ]]; then
    echo "Preserving native Journey state because runner process ownership is unresolved." >&2
    safe_to_remove=0
    status=1
  elif [[ -n "$native_root" ]] \
      && ! python3 "$ROOT/e2e/journey/native_host_cleanup.py" --native-root "$native_root"; then
    safe_to_remove=0
    status=1
  fi
  if (( services_started )); then
    if ! journey_stop_host_services; then
      safe_to_remove=0
      status=1
    fi
  fi
  journey_compose_cleanup
  if [[ -n "$native_root" && $safe_to_remove == 1 ]]; then
    if ! find "$native_root" -type d -exec chmod u+w {} + || ! rm -rf "$native_root"; then
      echo "Could not remove the isolated native Journey state: $native_root" >&2
      status=1
    fi
  elif [[ -n "$native_root" ]]; then
    echo "Preserving isolated native Journey state for recovery: $native_root" >&2
  fi
  if ! journey_release_native_lock; then status=1; fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

journey_acquire_native_lock "$ROOT"
python3 "$ROOT/e2e/journey/native_preflight.py" --gateway-port 4000
journey_compose_init "$ROOT" native

node_major="$(node -p 'process.versions.node.split(".")[0]')"
pnpm_path="$(command -v pnpm || true)"
corepack_path="$(command -v corepack || true)"
if [[ "$node_major" != "24" || -z "$corepack_path" ]]; then
  echo "Native Journey requires Node 24 and Corepack." >&2
  exit 2
fi
if [[ -z "$pnpm_path" ]] || ! python3 "$ROOT/e2e/journey/package_manager_shims.py" \
    verify-corepack "$pnpm_path" "$corepack_path"; then
  echo "Native Journey requires the pnpm shim owned by the active Corepack package." >&2
  exit 2
fi

candidate_index="$ROOT/.journey/release/journey-candidate/release-index.json"
if [[ ! -s "$candidate_index" ]]; then
  echo "Native Journey candidate index is missing: $candidate_index" >&2
  exit 2
fi
actual_source_commit="$(git -C "$ROOT" rev-parse HEAD)"
source_commit="${KB_JOURNEY_EXPECTED_SOURCE_COMMIT:-$actual_source_commit}"
if [[ "$actual_source_commit" != "$source_commit" ]]; then
  echo "Native Journey checkout does not match the expected GitHub source commit." >&2
  exit 2
fi
python3 "$ROOT/e2e/journey/native_source_clean.py" --root "$ROOT"
source_tree="$(git -C "$ROOT" rev-parse "$source_commit^{tree}")"
candidate_identity="$(python3 "$ROOT/e2e/journey/candidate_provenance.py" verify \
  --root "$ROOT" --expected-commit "$source_commit" --expected-tree "$source_tree")"
index_sha="$(python3 -c 'import json,sys; print(json.load(sys.stdin)["releaseIndexSha256"])' <<<"$candidate_identity")"
release_digest="$(python3 -c 'import json,sys; print(json.load(sys.stdin)["releaseDigest"])' <<<"$candidate_identity")"
inventory_sha="$(python3 -c 'import json,sys; print(json.load(sys.stdin)["inventorySha256"])' <<<"$candidate_identity")"
installer="$ROOT/tools/kb-create/install.sh"
if [[ ! -f "$installer" ]]; then
  echo "Native Journey installer script is missing: $installer" >&2
  exit 2
fi

native_root="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/kb-journey-native.XXXXXX")"
journey_configure_native_isolation "$native_root"
export KB_JOURNEY_NATIVE_ROOT="$native_root"
run_id="$(date -u +%Y%m%dT%H%M%SZ)-$$"
report_root="$ROOT/.journey/reports/native/macos/$source_commit/$index_sha/$run_id"
mkdir -p "$report_root"
plan_file="$native_root/selection.json"
mock_port_file="$native_root/mock-llm.port"

if [[ -z "${KB_JOURNEY_CASES:-}" ]]; then
  export KB_JOURNEY_CASES="$(python3 e2e/journey/select_from_cases.py --release-local-steps)"
  if [[ -z "$KB_JOURNEY_CASES" ]]; then
    echo "No claimed local release steps were found." >&2
    exit 1
  fi
fi
export KB_JOURNEY_SELECTION_MODE=local
python3 e2e/journey/select_from_cases.py > "$plan_file"
python3 - "$plan_file" <<'PY'
import json, sys
plan = json.load(open(sys.argv[1], encoding="utf-8"))
if not plan.get("runners"):
    raise SystemExit("Native local Journey selection resolved no registered runner owners.")
print("Selected native local Journey runners:", ", ".join(plan["runners"]))
PY

export KB_JOURNEY_GIT_REVISION="$source_commit"
export KB_JOURNEY_EXPECTED_SOURCE_COMMIT="$source_commit"
export KB_JOURNEY_EXPECTED_SOURCE_TREE="$source_tree"
export KB_JOURNEY_EXPECTED_RELEASE_INDEX_SHA256="$index_sha"
export KB_JOURNEY_EXPECTED_RELEASE_DIGEST="$release_digest"
export KB_JOURNEY_EXPECTED_INVENTORY_SHA256="$inventory_sha"
export KB_JOURNEY_NATIVE_RUN_ID="$run_id"
export KB_JOURNEY_NATIVE_REPORT_OUTPUT_ROOT="$ROOT/.journey/reports"
export KB_JOURNEY_RELEASE_CANDIDATE_REQUIRED=true
export KB_JOURNEY_WORKSPACE_ROOT="$ROOT"
export KB_JOURNEY_WORKSPACE_SOURCE="$ROOT"
export KB_JOURNEY_RUNNER_PATH="$PATH"
export KB_JOURNEY_INSTALLER_PATH="$installer"
export KB_JOURNEY_STUDIO_PLAYWRIGHT_BIN="$ROOT/e2e/studio/node_modules/.bin/playwright"
export KB_JOURNEY_STUDIO_PLAYWRIGHT_CONFIG="$ROOT/e2e/journey/studio-playwright.config.mjs"
export KB_JOURNEY_STUDIO_TEST_DIR="$ROOT/.journey/runner-inputs/studio-specs"
export KB_CREATE_DOWNLOAD_BASE_URL=""

if python3 - "$plan_file" <<'PY' | rg -q 'e2e/studio/'
import json, sys
plan = json.load(open(sys.argv[1], encoding="utf-8"))
print(" ".join(plan.get("stepSources", [])))
PY
then
  if [[ ! -x "$KB_JOURNEY_STUDIO_PLAYWRIGHT_BIN" || ! -d "$KB_JOURNEY_STUDIO_TEST_DIR" ]]; then
    echo "Selected native Journey claims require the staged Studio Playwright package and specs." >&2
    exit 2
  fi
fi

services_started=1
journey_start_host_services
sealer="${KB_JOURNEY_RELEASE_INDEX_SEALER:-}"
if [[ -z "$sealer" || ! -x "$sealer" ]]; then
  sealer="$(command -v kb-create-release-index || true)"
fi
if [[ -z "$sealer" || ! -x "$sealer" ]]; then
  sealer="$native_root/kb-create-release-index"
  (cd "$ROOT/tools/kb-create" && CGO_ENABLED=0 go build -trimpath -ldflags '-s -w' -o "$sealer" ./v2/cmd/kb-create-release-index)
fi
export KB_JOURNEY_RELEASE_INDEX_SEALER="$sealer"

loopback_origin_root="$native_root/release-origin"
loopback_candidate_dir="$loopback_origin_root/journey-candidate"
loopback_work_dir="$native_root/loopback-index"
mkdir -p "$loopback_candidate_dir" "$loopback_work_dir"
loopback_release_digest="$(PYTHONPATH="$ROOT/e2e/journey" python3 - \
  "$ROOT/.journey/release/journey-candidate" \
  "$loopback_candidate_dir" \
  "$loopback_work_dir" \
  "$sealer" \
  "$JOURNEY_REGISTRY_HOST_URL" <<'PY'
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

from installer_case_steps import _stage_candidate_release_manifests

src_dir = Path(sys.argv[1])
dst_dir = Path(sys.argv[2])
work_dir = Path(sys.argv[3])
sealer = sys.argv[4]
registry_url = sys.argv[5].rstrip("/")

index_names = {"release-index.json", "release-index-update.json", "release-index-jump.json", "release-index-canary.json"}
for entry in src_dir.iterdir():
    target = dst_dir / entry.name
    if entry.name in index_names:
        continue
    if entry.is_dir():
        shutil.copytree(entry, target, symlinks=True)
    else:
        try:
            os.link(entry, target)
        except OSError:
            shutil.copy2(entry, target)

primary_digest = ""
for name in sorted(index_names):
    src_index = src_dir / name
    if not src_index.is_file():
        continue
    data = json.loads(src_index.read_text(encoding="utf-8"))
    defaults = data.get("marketplaceDefaults")
    if isinstance(defaults, list):
        for pin in defaults:
            if not isinstance(pin, dict):
                continue
            source = pin.get("source")
            if isinstance(source, dict) and source.get("kind") == "npm" and isinstance(source.get("url"), str):
                source["url"] = registry_url
    data.pop("digest", None)
    manifest_root = work_dir / f"manifests-{name}"
    _stage_candidate_release_manifests(data, manifest_root)
    input_path = work_dir / f"input-{name}"
    input_path.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    out_path = dst_dir / name
    result = subprocess.run(
        [sealer, "--input", str(input_path), "--manifest-root", str(manifest_root), "--output", str(out_path)],
        capture_output=True, text=True, check=False,
    )
    if result.returncode != 0:
        detail = (result.stderr or result.stdout).strip()
        raise SystemExit(f"Could not re-seal loopback {name}: {detail}")
    if name == "release-index.json":
        sealed = json.loads(out_path.read_text(encoding="utf-8"))
        primary_digest = str(sealed.get("digest") or "")

if not primary_digest:
    raise SystemExit("Loopback re-sealed release-index.json omitted its catalog digest")
print(primary_digest)
PY
)"
export KB_JOURNEY_LOOPBACK_RELEASE_DIGEST="$loopback_release_digest"

journey_stop_native_origin
JOURNEY_HOST_STATE="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/kb-journey-native-origin.XXXXXX")"
origin_port_file="$JOURNEY_HOST_STATE/origin.port"
python3 "$ROOT/e2e/journey/native_origin.py" \
  --root "$loopback_origin_root" --port-file "$origin_port_file" \
  > "$JOURNEY_HOST_STATE/origin.log" 2>&1 &
JOURNEY_HOST_PIDS=("$!")
for _ in {1..60}; do
  if [[ -s "$origin_port_file" ]]; then
    origin_port="$(cat "$origin_port_file")"
    if [[ "$origin_port" =~ ^[0-9]+$ ]] \
        && curl --fail --silent "http://127.0.0.1:$origin_port/journey-candidate/release-index.json" >/dev/null; then
      JOURNEY_NATIVE_ORIGIN_URL="http://127.0.0.1:$origin_port"
      export JOURNEY_NATIVE_ORIGIN_URL
      export KB_CREATE_DOWNLOAD_BASE_URL="$JOURNEY_NATIVE_ORIGIN_URL"
      echo "Journey loopback candidate origin: $JOURNEY_NATIVE_ORIGIN_URL (re-sealed marketplaceDefaults -> $JOURNEY_REGISTRY_HOST_URL)." >&2
      break
    fi
  fi
  if ! kill -0 "${JOURNEY_HOST_PIDS[0]}" 2>/dev/null; then
    echo "Loopback candidate origin exited before readiness." >&2
    cat "$JOURNEY_HOST_STATE/origin.log" >&2
    exit 1
  fi
  sleep 1
done
if [[ -z "$JOURNEY_NATIVE_ORIGIN_URL" ]]; then
  echo "Loopback candidate origin did not become ready." >&2
  cat "$JOURNEY_HOST_STATE/origin.log" >&2
  exit 1
fi
python3 "$ROOT/e2e/journey/mock_llm_server.py" --host 127.0.0.1 --port 0 --port-file "$mock_port_file" \
  > "$native_root/mock-llm.log" 2>&1 &
mock_pid=$!
for _ in {1..100}; do
  if [[ -s "$mock_port_file" ]]; then break; fi
  if ! kill -0 "$mock_pid" 2>/dev/null; then
    echo "Native deterministic mock LLM exited before readiness." >&2
    cat "$native_root/mock-llm.log" >&2
    exit 1
  fi
  sleep 0.1
done
if [[ ! -s "$mock_port_file" ]]; then
  echo "Native deterministic mock LLM did not publish its assigned port." >&2
  if [[ -f "$native_root/mock-llm.log" ]]; then
    cat "$native_root/mock-llm.log" >&2
  fi
  exit 1
fi
export KB_JOURNEY_LLM_MOCK_BASE_URL="http://127.0.0.1:$(cat "$mock_port_file")"
export KB_JOURNEY_REGISTRY="$JOURNEY_REGISTRY_HOST_URL"
export KB_JOURNEY_REGISTRY_URL="$JOURNEY_REGISTRY_HOST_URL"
export NPM_CONFIG_REGISTRY="$JOURNEY_REGISTRY_HOST_URL"

python3 e2e/journey/native_launcher.py "$plan_file" "$report_root" &
native_launcher_pid=$!
wait "$native_launcher_pid"
native_launcher_pid=""
