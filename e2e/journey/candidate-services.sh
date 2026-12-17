#!/usr/bin/env bash

# Shared candidate origin and package-registry lifecycle for container and
# native installer journeys. Source this file from the owning journey entry.

JOURNEY_HOST_PIDS=()
JOURNEY_HOST_STATE=""
JOURNEY_PUBLISHER_ID=""
JOURNEY_REGISTRY_HOST_URL=""
JOURNEY_NATIVE_ORIGIN_URL=""
JOURNEY_REGISTRY_STARTED=0
JOURNEY_NATIVE_REGISTRY_PID=""
JOURNEY_NATIVE_REGISTRY_STATE=""
JOURNEY_NATIVE_REGISTRY_CHILD_PID_FILE=""
# Same Verdaccio major as the `verdaccio` image in e2e/docker-compose.yml
# (test_journey_compose.py keeps them equal).
JOURNEY_NATIVE_VERDACCIO_SPEC="verdaccio@5"

# Native lane (JOURNEY_LANE_CONTAINER_RUNTIME=none): the owner runs the same
# Verdaccio and the same e2e/verdaccio/config.yaml as a host process, with its
# storage under a run-owned temp directory.
journey_start_native_registry() {
  local root="$KB_JOURNEY_WORKSPACE_SOURCE" temp_root="${RUNNER_TEMP:-${TMPDIR:-/tmp}}" port attempt owner_state
  if [[ -n "$JOURNEY_NATIVE_REGISTRY_PID" ]]; then
    if journey_native_registry_owner_running "$JOURNEY_NATIVE_REGISTRY_PID"; then return 0; fi
    owner_state="$(ps -p "$JOURNEY_NATIVE_REGISTRY_PID" -o stat= 2>/dev/null)"
    owner_state="${owner_state//[[:space:]]/}"
    if kill -0 "$JOURNEY_NATIVE_REGISTRY_PID" 2>/dev/null && [[ "$owner_state" != Z* ]]; then
      echo "Refusing to reuse an unverified native registry owner process." >&2
      return 1
    fi
    if ! journey_stop_native_registry; then return 1; fi
  fi
  JOURNEY_NATIVE_REGISTRY_STATE=$(mktemp -d "$temp_root/kb-journey-native-registry.XXXXXX")
  mkdir -p "$JOURNEY_NATIVE_REGISTRY_STATE/storage"
  JOURNEY_NATIVE_REGISTRY_CHILD_PID_FILE="$JOURNEY_NATIVE_REGISTRY_STATE/verdaccio.pid"
  sed "s#/verdaccio/storage#$JOURNEY_NATIVE_REGISTRY_STATE/storage#g" "$root/e2e/verdaccio/config.yaml" \
    > "$JOURNEY_NATIVE_REGISTRY_STATE/config.yaml"
  python3 "$root/e2e/journey/native_registry.py" \
    --config "$JOURNEY_NATIVE_REGISTRY_STATE/config.yaml" \
    --log "$JOURNEY_NATIVE_REGISTRY_STATE/verdaccio.log" \
    --pid-file "$JOURNEY_NATIVE_REGISTRY_CHILD_PID_FILE" \
    --port-file "$JOURNEY_NATIVE_REGISTRY_STATE/verdaccio.port" -- \
    npx --yes "$JOURNEY_NATIVE_VERDACCIO_SPEC" --config "$JOURNEY_NATIVE_REGISTRY_STATE/config.yaml" \
    --listen "127.0.0.1:0" &
  JOURNEY_NATIVE_REGISTRY_PID=$!
  for attempt in {1..90}; do
    if [[ -s "$JOURNEY_NATIVE_REGISTRY_STATE/verdaccio.port" ]]; then
      port="$(cat "$JOURNEY_NATIVE_REGISTRY_STATE/verdaccio.port")"
    else
      port=""
    fi
    if [[ "$port" =~ ^[0-9]+$ ]] && kill -0 "$JOURNEY_NATIVE_REGISTRY_PID" 2>/dev/null \
        && curl --fail --silent "http://127.0.0.1:$port/-/ping" >/dev/null; then
      JOURNEY_REGISTRY_HOST_URL="http://127.0.0.1:$port"
      export JOURNEY_REGISTRY_HOST_URL
      echo "Journey registry: $JOURNEY_REGISTRY_HOST_URL (owned Verdaccio process, loopback, run-owned storage)." >&2
      return 0
    fi
    if ! kill -0 "$JOURNEY_NATIVE_REGISTRY_PID" 2>/dev/null; then
      break
    fi
    sleep 1
  done
  echo "Native Verdaccio did not become ready." >&2
  printf 'Next: cat %q\n' "$JOURNEY_NATIVE_REGISTRY_STATE/verdaccio.log" >&2
  return 1
}

journey_native_registry_owner_running() {
  local pid="$1" state command expected_owner="${2:-}"
  if [[ -z "$expected_owner" ]]; then
    expected_owner="$KB_JOURNEY_WORKSPACE_SOURCE/e2e/journey/native_registry.py"
  fi
  kill -0 "$pid" 2>/dev/null || return 1
  state="$(ps -p "$pid" -o stat= 2>/dev/null)"
  state="${state//[[:space:]]/}"
  case "$state" in Z*|'') return 1 ;; esac
  command="$(ps -p "$pid" -o command= 2>/dev/null)"
  [[ "$command" == *"$expected_owner"* ]] || return 1
  return 0
}

journey_stop_native_registry() {
  local status=0 wait_status attempt owner_state
  if [[ -n "$JOURNEY_NATIVE_REGISTRY_PID" ]]; then
    if journey_native_registry_owner_running "$JOURNEY_NATIVE_REGISTRY_PID"; then
      if ! kill -TERM "$JOURNEY_NATIVE_REGISTRY_PID"; then
        printf 'Could not signal the verified native registry owner process %s.\n' \
          "$JOURNEY_NATIVE_REGISTRY_PID" >&2
        return 1
      fi
    elif kill -0 "$JOURNEY_NATIVE_REGISTRY_PID" 2>/dev/null; then
      owner_state="$(ps -p "$JOURNEY_NATIVE_REGISTRY_PID" -o stat= 2>/dev/null)"
      owner_state="${owner_state//[[:space:]]/}"
      case "$owner_state" in
        Z*) : ;; # This is our unreaped direct child; wait reaps it without signalling its PID.
        *)
          printf 'Refusing to signal unverified native registry process %s.\n' \
            "$JOURNEY_NATIVE_REGISTRY_PID" >&2
          return 1
          ;;
      esac
    fi
    for attempt in {1..100}; do
      if ! journey_native_registry_owner_running "$JOURNEY_NATIVE_REGISTRY_PID"; then break; fi
      owner_state="$(ps -p "$JOURNEY_NATIVE_REGISTRY_PID" -o stat= 2>/dev/null)"
      owner_state="${owner_state//[[:space:]]/}"
      case "$owner_state" in Z*) break ;; esac
      sleep 0.1
    done
    if journey_native_registry_owner_running "$JOURNEY_NATIVE_REGISTRY_PID" \
        || kill -0 "$JOURNEY_NATIVE_REGISTRY_PID" 2>/dev/null \
           && [[ "$(ps -p "$JOURNEY_NATIVE_REGISTRY_PID" -o stat= 2>/dev/null)" != *Z* ]]; then
      printf 'Native registry owner did not finish its owned process-tree teardown; preserving %s.\n' \
        "$JOURNEY_NATIVE_REGISTRY_STATE" >&2
      return 1
    fi
    if wait "$JOURNEY_NATIVE_REGISTRY_PID" 2>/dev/null; then
      :
    else
      wait_status=$?
      if (( wait_status != 143 && wait_status != 127 )); then
        echo "Native Verdaccio exited with status $wait_status." >&2
        status=1
      fi
    fi
    JOURNEY_NATIVE_REGISTRY_PID=""
  fi
  if [[ -n "$JOURNEY_NATIVE_REGISTRY_CHILD_PID_FILE" \
        && -e "$JOURNEY_NATIVE_REGISTRY_CHILD_PID_FILE" ]]; then
    printf 'Native registry owner exited without removing its child identity record; preserving %s.\n' \
      "$JOURNEY_NATIVE_REGISTRY_STATE" >&2
    return 1
  fi
  JOURNEY_NATIVE_REGISTRY_CHILD_PID_FILE=""
  if [[ -n "$JOURNEY_NATIVE_REGISTRY_STATE" ]]; then
    rm -rf "$JOURNEY_NATIVE_REGISTRY_STATE"
    JOURNEY_NATIVE_REGISTRY_STATE=""
  fi
  return "$status"
}

journey_start_registry() {
  if [[ "$JOURNEY_LANE_CONTAINER_RUNTIME" == "none" ]]; then
    if [[ "${KB_JOURNEY_REUSE_REGISTRY:-0}" != "0" ]]; then
      echo "Registry reuse is supported only by the container Journey lane." >&2
      return 2
    fi
    journey_start_native_registry
    return
  fi
  if (( ! COMPOSE_AVAILABLE )); then
    echo "Journey registry needs Docker Compose. Next: install Docker Compose and call e2e/journey/run.sh." >&2
    return 2
  fi
  if (( ! JOURNEY_REGISTRY_STARTED )); then
    if [[ "${KB_JOURNEY_REUSE_REGISTRY:-0}" != "1" ]]; then
      # Default and explicit record mode clear candidate metadata offline.
      # Third-party tarballs stay cached in the Verdaccio volume.
      journey_compose run --rm --no-deps --entrypoint sh verdaccio -s -- /verdaccio/storage \
        < e2e/verdaccio/clear-candidates.sh
    fi
    journey_compose up -d --wait verdaccio
    JOURNEY_REGISTRY_STARTED=1
  fi
  local published_port host_port
  published_port=$(journey_compose port verdaccio 4873)
  host_port="${published_port##*:}"
  if [[ -z "$host_port" || "$host_port" == *[!0-9]* ]]; then
    echo "Compose did not return the published Verdaccio port." >&2
    printf 'Next: %s port verdaccio 4873\n' "${JOURNEY_COMPOSE[*]}" >&2
    return 1
  fi
  JOURNEY_REGISTRY_HOST_URL="http://127.0.0.1:$host_port"
  export JOURNEY_REGISTRY_HOST_URL
  echo "Journey registry: $JOURNEY_REGISTRY_HOST_URL (third-party tarball cache retained in the Verdaccio volume)." >&2
}

journey_install_candidate_runtime() {
  local index_path="$1" packages_directory="$2" install_root="$3" root
  journey_compose_require_workspace_source || return
  root="$KB_JOURNEY_WORKSPACE_SOURCE"
  journey_start_registry || return
  (
    cd "$root/tools/kb-create"
    go run ./cmd/candidate-runtime-root \
      --index "$index_path" \
      --packages "$packages_directory" \
      --root "$install_root" \
      --registry "$JOURNEY_REGISTRY_HOST_URL"
  )
}

journey_install_workspace_dependencies() {
  journey_start_registry || return
  pnpm install --frozen-lockfile --registry "$JOURNEY_REGISTRY_HOST_URL"
}

journey_stop_registry() {
  if [[ "$JOURNEY_LANE_CONTAINER_RUNTIME" == "none" ]]; then
    journey_stop_native_registry
    return
  fi
  (( ! COMPOSE_AVAILABLE )) && return 0
  if journey_compose stop verdaccio >/dev/null; then
    JOURNEY_REGISTRY_STARTED=0
  else
    return 1
  fi
}

journey_start_candidate_registry() {
  local packages_directory="$1" candidate_directory="$2" registry_pipe="$3" root
  journey_compose_require_workspace_source || return
  root="$KB_JOURNEY_WORKSPACE_SOURCE"
  journey_start_registry
  node "$root/e2e/journey/candidate-package-registry.mjs" \
    "$packages_directory" "$candidate_directory" 0 "$JOURNEY_REGISTRY_HOST_URL" > "$registry_pipe" &
  JOURNEY_CANDIDATE_REGISTRY_PID=$!
  if ! IFS= read -r JOURNEY_CANDIDATE_REGISTRY_URL < "$registry_pipe"; then
    echo "Candidate package registry exited before reporting its URL." >&2
    if kill -0 "$JOURNEY_CANDIDATE_REGISTRY_PID" 2>/dev/null; then
      if ! kill "$JOURNEY_CANDIDATE_REGISTRY_PID"; then
        printf 'Could not stop candidate package registry process %s.\n' "$JOURNEY_CANDIDATE_REGISTRY_PID" >&2
        return 1
      fi
      local registry_status
      if wait "$JOURNEY_CANDIDATE_REGISTRY_PID"; then
        :
      else
        registry_status=$?
        if (( registry_status != 143 )); then
          printf 'Candidate package registry process exited with status %s during cleanup.\n' "$registry_status" >&2
          return 1
        fi
      fi
    fi
    JOURNEY_CANDIDATE_REGISTRY_PID=""
    return 1
  fi
  export JOURNEY_CANDIDATE_REGISTRY_URL
  echo "Journey candidate registry: $JOURNEY_CANDIDATE_REGISTRY_URL (upstream $JOURNEY_REGISTRY_HOST_URL)."
}

journey_start_container_services() {
  local registry_mode=default
  if (( ! COMPOSE_AVAILABLE )); then
    echo "Journey container services need Docker Compose. Next: install Docker Compose and call e2e/journey/run.sh." >&2
    return 2
  fi
  journey_start_registry
  journey_compose up -d --wait origin
  if [[ ",${COMPOSE_PROFILES:-}," == *",marketplace-registry,"* ]]; then
    journey_compose up -d --wait marketplace-state marketplace-registry marketplace-tamper
  fi
  case "${KB_JOURNEY_REUSE_REGISTRY:-0}" in
    record) registry_mode=record ;;
    1) registry_mode=reuse ;;
  esac
  JOURNEY_PUBLISHER_ID=$(journey_compose run -d --name "journey-publisher-$$" \
    -e "PUBLISH_REGISTRY_MODE=$registry_mode" \
    -e "PUBLISHER_DIAGNOSTIC_NEXT=${JOURNEY_COMPOSE[*]} logs verdaccio" publisher)
}

journey_build_marketplace_registry_images() {
  local root
  journey_compose_require_workspace_source || return
  root="$KB_JOURNEY_WORKSPACE_SOURCE"
  if ! (cd "$root" && bash tools/release/prepare-platform-image-deploys.sh registry-journey); then
    echo "Marketplace Registry Docker build inputs could not be prepared. Next: bash tools/release/prepare-platform-image-deploys.sh registry-journey" >&2
    return 1
  fi
  journey_compose build marketplace-state marketplace-registry
}

journey_wait_container_publisher() {
  local exit_code log_path
  if [[ -z "$JOURNEY_PUBLISHER_ID" ]]; then
    echo "Journey package publisher was not started. Next: call journey_start_container_services from e2e/journey/run.sh." >&2
    return 2
  fi
  exit_code=$(docker wait "$JOURNEY_PUBLISHER_ID")
  if [[ "$exit_code" != "0" ]]; then
    if ! log_path=$(docker logs "$JOURNEY_PUBLISHER_ID" 2>&1 | python3 e2e/journey/container_outcomes.py --report-dir .journey/reports --write-log-name publisher); then
      echo "Journey package publisher container exited $exit_code; its logs could not be captured or saved. Next: docker logs $JOURNEY_PUBLISHER_ID" >&2
      return 1
    fi
    echo "Journey package publisher container exited $exit_code. Next: cat $log_path" >&2
    return 1
  fi
}

journey_stop_container_services() {
  local status=0
  if [[ -n "$JOURNEY_PUBLISHER_ID" ]]; then
    if ! docker rm -f "$JOURNEY_PUBLISHER_ID" >/dev/null; then
      echo "Could not remove journey publisher container $JOURNEY_PUBLISHER_ID. Next: docker rm -f $JOURNEY_PUBLISHER_ID" >&2
      status=1
    fi
    JOURNEY_PUBLISHER_ID=""
  fi
  (( ! COMPOSE_AVAILABLE )) && return "$status"
  if ! journey_compose stop publisher verdaccio origin >/dev/null; then
    echo "Could not stop journey publisher, Verdaccio, or origin services. Next: e2e/journey/run.sh --down" >&2
    status=1
  fi
  if [[ ",${COMPOSE_PROFILES:-}," == *",marketplace-registry,"* ]] && \
     ! journey_compose stop marketplace-tamper marketplace-registry marketplace-state >/dev/null; then
    echo "Could not stop the opt-in Marketplace Registry services. Next: e2e/journey/run.sh --down" >&2
    status=1
  fi
  return "$status"
}

journey_start_native_origin() {
  local root port_file port attempt
  journey_compose_require_workspace_source || return
  root="$KB_JOURNEY_WORKSPACE_SOURCE"
  if [[ -n "$JOURNEY_HOST_STATE" ]] && (( ${#JOURNEY_HOST_PIDS[@]} > 0 )) \
      && kill -0 "${JOURNEY_HOST_PIDS[0]}" 2>/dev/null; then
    return 0
  fi
  if [[ ! -s "$root/.journey/release/journey-candidate/release-index.json" ]]; then
    echo "Journey candidate release index is missing under $root/.journey/release." >&2
    return 1
  fi
  JOURNEY_HOST_STATE=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/kb-journey-native-origin.XXXXXX")
  port_file="$JOURNEY_HOST_STATE/origin.port"
  python3 "$root/e2e/journey/native_origin.py" \
    --root "$root/.journey/release" --port-file "$port_file" \
    > "$JOURNEY_HOST_STATE/origin.log" 2>&1 &
  JOURNEY_HOST_PIDS=("$!")

  for attempt in {1..60}; do
    if [[ -s "$port_file" ]]; then
      port="$(cat "$port_file")"
      if [[ "$port" =~ ^[0-9]+$ ]] \
          && curl --fail --silent "http://127.0.0.1:$port/journey-candidate/release-index.json" >/dev/null; then
        JOURNEY_NATIVE_ORIGIN_URL="http://127.0.0.1:$port"
        export JOURNEY_NATIVE_ORIGIN_URL
        export KB_CREATE_DOWNLOAD_BASE_URL="$JOURNEY_NATIVE_ORIGIN_URL"
        echo "Journey candidate origin: $JOURNEY_NATIVE_ORIGIN_URL (loopback only)." >&2
        return 0
      fi
    fi
    if ! kill -0 "${JOURNEY_HOST_PIDS[0]}" 2>/dev/null; then
      break
    fi
    sleep 1
  done
  echo "Native candidate origin did not become ready." >&2
  printf 'Next: cat %q\n' "$JOURNEY_HOST_STATE/origin.log" >&2
  journey_stop_native_origin || true
  return 1
}

journey_stop_native_origin() {
  local status=0 pid wait_status
  for pid in ${JOURNEY_HOST_PIDS[@]+"${JOURNEY_HOST_PIDS[@]}"}; do
    if kill -0 "$pid" 2>/dev/null && ! kill "$pid" 2>/dev/null; then
      printf 'Could not stop native candidate origin process %s.\n' "$pid" >&2
      status=1
      continue
    fi
    if wait "$pid" 2>/dev/null; then
      :
    else
      wait_status=$?
      if (( wait_status != 143 && wait_status != 127 )); then
        printf 'Native candidate origin exited with status %s.\n' "$wait_status" >&2
        status=1
      fi
    fi
  done
  JOURNEY_HOST_PIDS=()
  if [[ -n "$JOURNEY_HOST_STATE" ]]; then
    rm -rf "$JOURNEY_HOST_STATE"
    JOURNEY_HOST_STATE=""
  fi
  JOURNEY_NATIVE_ORIGIN_URL=""
  unset JOURNEY_NATIVE_ORIGIN_URL KB_CREATE_DOWNLOAD_BASE_URL
  return "$status"
}

journey_start_host_services() {
  local root
  journey_compose_require_workspace_source || return
  root="$KB_JOURNEY_WORKSPACE_SOURCE"
  journey_start_registry
  journey_start_native_origin || return

  local attempt
  for attempt in {1..60}; do
    if curl --fail --silent "$JOURNEY_NATIVE_ORIGIN_URL/journey-candidate/release-index.json" >/dev/null \
      && curl --fail --silent "$JOURNEY_REGISTRY_HOST_URL/-/ping" >/dev/null; then
      PUBLISH_PACKAGES_DIR="$root/e2e/packages" VERDACCIO_URL="$JOURNEY_REGISTRY_HOST_URL" sh "$root/e2e/publisher/publish.sh"
      return
    fi
    if [[ -z "$JOURNEY_HOST_STATE" ]] || ! kill -0 "${JOURNEY_HOST_PIDS[0]}" 2>/dev/null; then
      echo "Candidate origin stopped before readiness." >&2
      [[ -n "$JOURNEY_HOST_STATE" ]] && printf 'Next: cat %q\n' "$JOURNEY_HOST_STATE/origin.log" >&2
      return 1
    fi
    sleep 1
  done
  echo "Candidate origin and the journey registry did not become ready within 60 seconds." >&2
  printf 'Next: cat %q\n' "$JOURNEY_HOST_STATE/origin.log" >&2
  return 1
}

journey_stop_host_services() {
  local status=0
  if ! journey_stop_native_origin; then status=1; fi
  if ! journey_stop_registry; then
    echo "Could not stop the journey registry. Next: e2e/journey/run.sh --down" >&2
    status=1
  fi
  JOURNEY_REGISTRY_HOST_URL=""
  return "$status"
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  echo "Source e2e/journey/candidate-services.sh from a journey entry." >&2
  exit 2
fi
