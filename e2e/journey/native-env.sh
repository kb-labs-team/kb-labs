#!/usr/bin/env bash

# Keep native installer and Journey state inside one run-owned temporary root.
JOURNEY_NATIVE_LOCK_PID=""
JOURNEY_NATIVE_LOCK_READY=""

journey_acquire_native_lock() {
  local root="$1" lock_dir="${JOURNEY_NATIVE_LOCK_DIR:-${HOME:?}/.cache/kb-labs/journey-locks}" attempt
  mkdir -p "$lock_dir"
  JOURNEY_NATIVE_LOCK_READY="$lock_dir/kb-journey-native-lock-$$-$RANDOM.json"
  python3 "$root/e2e/journey/native_lock.py" \
    --root "$root" --lock-dir "$lock_dir" --ready-file "$JOURNEY_NATIVE_LOCK_READY" \
    --parent-pid "$$" &
  JOURNEY_NATIVE_LOCK_PID=$!
  for attempt in {1..100}; do
    if [[ -s "$JOURNEY_NATIVE_LOCK_READY" ]]; then return 0; fi
    if ! kill -0 "$JOURNEY_NATIVE_LOCK_PID" 2>/dev/null; then
      wait "$JOURNEY_NATIVE_LOCK_PID" 2>/dev/null || true
      JOURNEY_NATIVE_LOCK_PID=""
      printf 'Another native Journey already holds this workspace lock.\n' >&2
      return 2
    fi
    sleep 0.05
  done
  printf 'Native Journey did not acquire its workspace lock in time.\n' >&2
  journey_release_native_lock || true
  return 2
}

journey_release_native_lock() {
  local status=0 attempt
  if [[ -n "$JOURNEY_NATIVE_LOCK_PID" ]] && kill -0 "$JOURNEY_NATIVE_LOCK_PID" 2>/dev/null; then
    kill -TERM "$JOURNEY_NATIVE_LOCK_PID" 2>/dev/null || status=1
    for attempt in {1..20}; do
      kill -0 "$JOURNEY_NATIVE_LOCK_PID" 2>/dev/null || break
      sleep 0.05
    done
    if kill -0 "$JOURNEY_NATIVE_LOCK_PID" 2>/dev/null; then
      printf 'Native Journey lock owner did not exit after shutdown.\n' >&2
      status=1
    fi
    wait "$JOURNEY_NATIVE_LOCK_PID" 2>/dev/null || true
  fi
  JOURNEY_NATIVE_LOCK_PID=""
  if [[ -n "$JOURNEY_NATIVE_LOCK_READY" ]]; then
    rm -f "$JOURNEY_NATIVE_LOCK_READY" || status=1
    JOURNEY_NATIVE_LOCK_READY=""
  fi
  return "$status"
}

journey_configure_native_isolation() {
  local root="$1"
  export HOME="$root/home"
  export XDG_DATA_HOME="$root/xdg/data"
  export XDG_CONFIG_HOME="$root/xdg/config"
  export XDG_CACHE_HOME="$root/xdg/cache"
  export XDG_STATE_HOME="$root/xdg/state"
  export TMPDIR="$root/tmp"
  export RUNNER_TEMP="$TMPDIR"
  mkdir -p "$HOME" "$XDG_DATA_HOME" "$XDG_CONFIG_HOME" "$XDG_CACHE_HOME" \
    "$XDG_STATE_HOME" "$TMPDIR"
  export NPM_CONFIG_USERCONFIG="$HOME/.npmrc"
  unset KB_HOME KB_PLATFORM_ROOT KB_NET_OFFSET KB_PROJECT_ROOT KB_PROJECT_ID
  unset KB_JOURNEY_KB_CREATE_PATH KB_JOURNEY_CLI_PATH KB_JOURNEY_BASE_URL KB_GATEWAY_URL
  unset KB_CREATE_BINARY KB_CREATE_RELEASE_INDEX KB_CREATE_PACKAGE_TAG
}

journey_remove_native_root() {
  local root="${1:-}"
  if [[ -z "$root" ]]; then
    printf 'A run-owned native temporary root is required for cleanup.\n' >&2
    return 2
  fi
  [[ -e "$root" ]] || return 0
  # Go module cache source trees are deliberately read-only. Make the
  # run-owned directories removable without changing permissions outside it.
  find "$root" -type d -exec chmod u+w {} + || return
  rm -rf "$root"
}
