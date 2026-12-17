#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"
source "$ROOT/e2e/compose-owner.sh"
source "$ROOT/e2e/journey/candidate-services.sh"
lane="container"
if [[ "${1:-}" == "--native" ]]; then lane="native"; shift; fi
if (( $# )); then
  echo "Usage: $0 [--native]" >&2
  exit 2
fi

native_root=""
native_cleanup_safe=1
compose_initialized=0
if [[ "$lane" == "native" ]]; then
  source "$ROOT/e2e/journey/native-env.sh"
fi

cleanup() {
  local status=$?
  trap - EXIT INT TERM
  if [[ "$lane" == "native" ]]; then
    if (( compose_initialized )) && ! journey_stop_registry; then
      echo "Could not stop the native dependency-install registry; preserving $native_root" >&2
      native_cleanup_safe=0
      status=1
    fi
    if ! journey_release_native_lock; then status=1; fi
    if [[ -n "$native_root" && "$native_cleanup_safe" == 1 ]]; then
      # Go module downloads make directories read-only. Only adjust directories
      # in this run's isolated temporary root before removing it.
      find "$native_root" -type d -exec chmod u+w {} + || status=1
      rm -rf "$native_root" || status=1
    elif [[ -n "$native_root" ]]; then
      echo "Native dependency-install state preserved at $native_root" >&2
    fi
  fi
  journey_compose_cleanup
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

if [[ "$lane" == "native" ]]; then
  journey_acquire_native_lock "$ROOT"
  native_temp_parent="${RUNNER_TEMP:-${TMPDIR:-/tmp}}"
  mkdir -p "$native_temp_parent"
  native_root="$(mktemp -d "$native_temp_parent/kb-journey-native-deps.XXXXXX")"
  journey_configure_native_isolation "$native_root"
  export KB_JOURNEY_NATIVE_ROOT="$native_root"
fi

journey_compose_init "$ROOT" "$lane"
compose_initialized=1

corepack install
journey_install_workspace_dependencies
