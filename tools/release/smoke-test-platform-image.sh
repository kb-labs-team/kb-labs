#!/usr/bin/env bash
set -euo pipefail

if [ "$#" -ne 2 ]; then
  echo "Usage: $0 <image-name> <image-ref>" >&2
  exit 2
fi

image_name="$1"
image_ref="$2"
timeout_seconds="${SMOKE_TIMEOUT_SECONDS:-15}"

cid=""
cleanup() {
  if [ -n "$cid" ]; then
    docker rm -f "$cid" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

echo "Smoke-testing filesystem integrity for ${image_name} (${image_ref})"
docker run --rm --network none --entrypoint sh "$image_ref" -eu -c '
  if [ ! -f /app/dist/bin.cjs ] && [ ! -d /app/node_modules/.pnpm ]; then
    echo "Missing /app/node_modules/.pnpm inside runtime image" >&2
    exit 1
  fi
  if [ -d /app/node_modules/@kb-labs ]; then
    broken="$(find /app/node_modules/@kb-labs -maxdepth 2 -type l ! -exec test -e {} \; -print)"
    if [ -n "$broken" ]; then
      echo "Broken symlinks found under /app/node_modules/@kb-labs:" >&2
      printf "%s\n" "$broken" >&2
      exit 1
    fi
  fi
  if [ -d /app/node_modules/.pnpm ]; then
    broken_pnpm="$(find /app/node_modules/.pnpm -maxdepth 5 -path "*/@kb-labs/*" -type l ! -exec test -e {} \; -print)"
    if [ -n "$broken_pnpm" ]; then
      echo "Broken symlinks found under /app/node_modules/.pnpm:" >&2
      printf "%s\n" "$broken_pnpm" >&2
      exit 1
    fi
  fi
'

check_universal_errors() {
  local output="$1"
  local status="$2"
  local rc="$3"
  if printf '%s\n' "$output" | grep -Eq 'ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|ERR_PACKAGE_PATH_NOT_EXPORTED|Cannot find package|Cannot find module|SyntaxError'; then
    echo "Module/syntax error detected in ${image_name} (status=${status}, rc=${rc}):" >&2
    printf "%s\n" "$output" >&2
    exit 1
  fi
}

probe_http_in_container() {
  local target_cid="$1"
  local url="$2"
  local header="${3:-}"
  if [ -n "$header" ]; then
    docker exec "$target_cid" node -e \
      "fetch(process.argv[1], { headers: { 'x-internal-secret': process.argv[2] }, signal: AbortSignal.timeout(3000) }).then((r) => process.exit(r.status === 200 ? 0 : 1)).catch(() => process.exit(1))" \
      "$url" "$header" >/dev/null 2>&1
  else
    docker exec "$target_cid" node -e \
      "fetch(process.argv[1], { signal: AbortSignal.timeout(3000) }).then((r) => process.exit(r.status === 200 ? 0 : 1)).catch(() => process.exit(1))" \
      "$url" >/dev/null 2>&1
  fi
}

extra_args=()
if [ "$image_name" = "kb-gateway" ] && [ -n "${KB_SMOKE_ADAPTERS_DIR:-}" ]; then
  extra_args+=(
    -v "${KB_SMOKE_ADAPTERS_DIR}/node_modules:/app/.kb/adapters/node_modules:ro"
    -v "${KB_SMOKE_ADAPTERS_DIR}/marketplace.lock:/app/.kb/marketplace.lock:ro"
  )
  if [ -f "${KB_SMOKE_ADAPTERS_DIR}/gateway.override.json" ]; then
    extra_args+=(-v "${KB_SMOKE_ADAPTERS_DIR}/gateway.override.json:/app/.kb/kb.config.override.json:ro")
  fi
fi

echo "Smoke-testing container startup contract for ${image_name}"
cid="$(docker run -d --network none \
  ${extra_args[@]+"${extra_args[@]}"} \
  -e NODE_ENV=production \
  -e GATEWAY_PROJECT_SCOPE=platform \
  -e GATEWAY_JWT_SECRET=smoke-test-jwt-secret-minimum-32-bytes \
  -e GATEWAY_INTERNAL_SECRET=smoke-test-internal-secret \
  -e GATEWAY_BOOTSTRAP_ADMIN_PASSWORD=smoke-test-password-123 \
  -e KB_STATE_DAEMON_DATA_ROOT=/tmp/state \
  -e KB_STATE_DAEMON_PORT=7777 \
  -e KB_REGISTRY_PORT=5071 \
  -e KB_MARKETPLACE_PORT=5070 \
  -e KB_REGISTRY_URL=http://127.0.0.1:5071 \
  -e KB_STATE_DAEMON_URL=http://127.0.0.1:7777 \
  -e PORT=3000 \
  "$image_ref")"

mode="health"
health_urls=()
health_secret=""
case "$image_name" in
  kb-workflow)
    mode="expect-workflow-guard"
    ;;
  kb-rest-api|kb-mcp)
    mode="expect-project-unknown"
    ;;
  kb-gateway)
    if [ -n "${KB_SMOKE_ADAPTERS_DIR:-}" ]; then
      mode="health"
      health_urls=("http://127.0.0.1:4000/health")
    else
      mode="expect-gateway-transport-guard"
    fi
    ;;
  kb-state-daemon)
    health_urls=("http://127.0.0.1:7777/health")
    ;;
  kb-marketplace-registry)
    health_urls=("http://127.0.0.1:5071/health")
    health_secret="smoke-test-internal-secret"
    ;;
  kb-marketplace)
    health_urls=("http://127.0.0.1:5070/health")
    ;;
  kb-studio)
    health_urls=("http://127.0.0.1:3000/" "http://127.0.0.1:3000/health")
    ;;
  *)
    echo "Unknown image name for smoke check: ${image_name}" >&2
    exit 1
    ;;
esac

deadline="$(( $(date +%s) + timeout_seconds ))"
status="created"
rc="0"
output=""
while true; do
  status="$(docker inspect -f '{{.State.Status}}' "$cid")"
  rc="$(docker inspect -f '{{.State.ExitCode}}' "$cid")"
  output="$(docker logs "$cid" 2>&1 || true)"

  check_universal_errors "$output" "$status" "$rc"

  case "$mode" in
    expect-workflow-guard)
      if [ "$status" = "exited" ]; then
        if [ "$rc" -eq 64 ] && printf '%s\n' "$output" | grep -Eq 'marketplace\.lock|kb\.config\.json'; then
          echo "Smoke check passed for ${image_name} (expected composition guard rc=${rc})"
          exit 0
        fi
        echo "Unexpected exit for ${image_name} (status=${status}, rc=${rc}):" >&2
        printf "%s\n" "$output" >&2
        exit 1
      fi
      ;;
    expect-project-unknown)
      if [ "$status" = "exited" ]; then
        if [ "$rc" -ne 0 ] && [ "$rc" -ne 137 ] && printf '%s\n' "$output" | grep -Eq 'KB_PROJECT_UNKNOWN'; then
          echo "Smoke check passed for ${image_name} (expected KB_PROJECT_UNKNOWN rc=${rc})"
          exit 0
        fi
        echo "Unexpected exit for project-scoped ${image_name} (status=${status}, rc=${rc}):" >&2
        printf "%s\n" "$output" >&2
        exit 1
      fi
      ;;
    expect-gateway-transport-guard)
      if printf '%s\n' "$output" | grep -Eq 'KB_PROJECT_UNKNOWN|Platform startup failed'; then
        echo "Unexpected platform scope failure in ${image_name} (status=${status}, rc=${rc}):" >&2
        printf "%s\n" "$output" >&2
        exit 1
      fi
      if [ "$status" = "exited" ]; then
        if [ "$rc" -ne 0 ] && [ "$rc" -ne 137 ] && printf '%s\n' "$output" | grep -Eq 'Gateway requires the serviceTransport adapter'; then
          echo "Smoke check passed for ${image_name} (expected serviceTransport guard rc=${rc})"
          exit 0
        fi
        echo "Unexpected exit for bare ${image_name} (status=${status}, rc=${rc}):" >&2
        printf "%s\n" "$output" >&2
        exit 1
      fi
      ;;
    health)
      if printf '%s\n' "$output" | grep -Eq 'KB_PROJECT_UNKNOWN|Platform startup failed'; then
        echo "Startup error detected in ${image_name} (status=${status}, rc=${rc}):" >&2
        printf "%s\n" "$output" >&2
        exit 1
      fi
      if [ "$status" = "exited" ] || [ "$status" = "dead" ]; then
        echo "Platform-scoped image ${image_name} exited unexpectedly (status=${status}, rc=${rc}):" >&2
        printf "%s\n" "$output" >&2
        exit 1
      fi
      if [ "$status" = "running" ]; then
        all_ok=1
        for url in "${health_urls[@]}"; do
          if [ "$(date +%s)" -ge "$deadline" ]; then
            all_ok=0
            break
          fi
          if ! probe_http_in_container "$cid" "$url" "$health_secret"; then
            all_ok=0
            break
          fi
        done
        if [ "$all_ok" -eq 1 ] && [ "$(date +%s)" -lt "$deadline" ]; then
          echo "Smoke check passed for ${image_name} (status=${status}, health=200)"
          exit 0
        fi
      fi
      ;;
  esac

  if [ "$(date +%s)" -ge "$deadline" ]; then
    break
  fi
  sleep 1
done

echo "Smoke check timed out after ${timeout_seconds}s for ${image_name} (mode=${mode}, status=${status}, rc=${rc}):" >&2
printf "%s\n" "$output" >&2
exit 1
