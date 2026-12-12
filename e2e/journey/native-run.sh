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
    if ! journey_remove_native_root "$native_root"; then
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
  catalog="$native_root/cases.json"
  node ./cli/bin/dist/bin.js qa cases list --json > "$catalog"
  export KB_JOURNEY_CASES="$(python3 - "$catalog" <<'PY'
import json, sys
payload = json.load(open(sys.argv[1], encoding="utf-8"))
data = payload.get("data", payload)
cases = data.get("cases", []) if isinstance(data, dict) else []
ids = sorted(case["id"] for case in cases
             if isinstance(case, dict) and case.get("release") is True
             and case.get("status") in {"active", "planned"})
if not ids:
    raise SystemExit("No active or planned release cases were found.")
print(",".join(ids))
PY
)"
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
export KB_JOURNEY_STUDIO_PLAYWRIGHT_CONFIG="$ROOT/e2e/studio/journey-playwright.config.mjs"
export KB_JOURNEY_STUDIO_TEST_DIR="$ROOT/.journey/runner-inputs/studio-specs"
export KB_CREATE_DOWNLOAD_BASE_URL=""

if python3 "$ROOT/e2e/journey/native_plan_requires_studio.py" "$plan_file"; then
  if [[ ! -x "$KB_JOURNEY_STUDIO_PLAYWRIGHT_BIN" || ! -d "$KB_JOURNEY_STUDIO_TEST_DIR" ]]; then
    echo "Selected native Journey claims require the staged Studio Playwright package and specs." >&2
    exit 2
  fi
fi

services_started=1
journey_start_host_services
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
  if kill -0 "$mock_pid" 2>/dev/null; then
    process_state="$(ps -o stat= -p "$mock_pid" 2>/dev/null | tr -d '[:space:]' || true)"
    echo "Mock LLM process state: ${process_state:-unavailable} (pid $mock_pid)." >&2
    if command -v lsof >/dev/null 2>&1; then
      lsof -nP -a -p "$mock_pid" -iTCP -sTCP:LISTEN >&2 || true
    fi
  else
    echo "Mock LLM process exited before publishing its port." >&2
  fi
  echo "Mock LLM startup log ($native_root/mock-llm.log):" >&2
  cat "$native_root/mock-llm.log" >&2 || true
  kill -TERM "$mock_pid" 2>/dev/null || true
  wait "$mock_pid" 2>/dev/null || true
  mock_pid=""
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
