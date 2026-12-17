#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"
source "$ROOT/e2e/compose-owner.sh"
source "$ROOT/e2e/journey/candidate-services.sh"
source "$ROOT/e2e/journey/native-env.sh"

native_root=""
smoke_pid=""
services_started=0

cleanup() {
  local status=$? safe_to_remove=1
  trap - EXIT INT TERM
  if [[ -n "$smoke_pid" ]] && kill -0 "$smoke_pid" 2>/dev/null; then
    kill -TERM "$smoke_pid" 2>/dev/null || status=1
    wait "$smoke_pid" 2>/dev/null || true
    smoke_pid=""
  fi
  if [[ -n "$native_root" && -e "$native_root/.native-runner-processes-remain" ]]; then
    echo "Preserving native installer smoke state because process ownership is unresolved." >&2
    status=1
    safe_to_remove=0
  elif [[ -n "$native_root" ]] \
      && ! python3 "$ROOT/e2e/journey/native_host_cleanup.py" --native-root "$native_root"; then
    status=1
    safe_to_remove=0
  fi
  if (( services_started && safe_to_remove )) && ! journey_stop_host_services; then
    status=1
    safe_to_remove=0
  fi
  journey_compose_cleanup
  if [[ -n "$native_root" && $safe_to_remove == 1 ]]; then
    if ! find "$native_root" -type d -exec chmod u+w {} + || ! rm -rf "$native_root"; then
      echo "Could not remove native installer smoke root: $native_root" >&2
      status=1
    fi
  elif [[ -n "$native_root" ]]; then
    echo "Preserving native installer smoke state for recovery: $native_root" >&2
  fi
  if ! journey_release_native_lock; then status=1; fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

journey_acquire_native_lock "$ROOT"
python3 "$ROOT/e2e/journey/native_preflight.py" --gateway-port 4000
# Hosted macOS has no container runtime: the lane declares it and the candidate
# service owner runs the same Verdaccio natively.
journey_compose_init "$ROOT" native

node_major="$(node -p 'process.versions.node.split(".")[0]')"
if [[ "$node_major" != "24" ]]; then
  echo "Native Marketplace smoke requires Node 24; found $(node --version)." >&2
  exit 1
fi
if ! command -v corepack >/dev/null 2>&1; then
  echo "Native Marketplace smoke requires Corepack from the Node 24 distribution." >&2
  exit 1
fi
if command -v pnpm >/dev/null 2>&1; then
  echo "Native Marketplace smoke must run without standalone pnpm on PATH." >&2
  exit 1
fi

native_root="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/native-installer-smoke.XXXXXX")"
journey_configure_native_isolation "$native_root"
export KB_JOURNEY_NATIVE_ROOT="$native_root"
export KB_JOURNEY_CASE_REPORT="$ROOT/.journey/reports/service-native-macos.json"
export KB_JOURNEY_EXPECTED_SOURCE_COMMIT="$(git -C "$ROOT" rev-parse HEAD)"
candidate_index="$ROOT/.journey/release/journey-candidate/release-index.json"
if [[ ! -s "$candidate_index" ]]; then
  echo "Native Journey release candidate index is missing: $candidate_index" >&2
  exit 1
fi
export KB_JOURNEY_EXPECTED_RELEASE_INDEX_SHA256="$(shasum -a 256 "$candidate_index" | awk '{print $1}')"

services_started=1
journey_start_host_services
export NPM_CONFIG_REGISTRY="$JOURNEY_REGISTRY_HOST_URL"
export KB_JOURNEY_REGISTRY_URL="$JOURNEY_REGISTRY_HOST_URL"
python3 e2e/journey/native_process_group.py -- node e2e/journey/native-macos-install.mjs &
smoke_pid=$!
wait "$smoke_pid"
smoke_pid=""
