#!/usr/bin/env bash
set -euo pipefail

if [ "$#" -ne 2 ]; then
  echo "Usage: $0 <image-name> <image-ref>" >&2
  exit 2
fi

image_name="$1"
image_ref="$2"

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
'

echo "Smoke-testing container module resolution for ${image_name}"
cid="$(docker run -d --network none \
  -e NODE_ENV=production \
  -e GATEWAY_PROJECT_SCOPE=platform \
  -e GATEWAY_JWT_SECRET=smoke-test-jwt-secret-minimum-32-bytes \
  -e GATEWAY_INTERNAL_SECRET=smoke-test-internal-secret \
  -e GATEWAY_BOOTSTRAP_ADMIN_PASSWORD=smoke-test-password-123 \
  -e KB_STATE_DAEMON_DATA_ROOT=/tmp/state \
  -e KB_REGISTRY_URL=http://127.0.0.1:5071 \
  -e KB_STATE_DAEMON_URL=http://127.0.0.1:7777 \
  -e PORT=3000 \
  "$image_ref")"
sleep 4

status="$(docker inspect -f '{{.State.Status}}' "$cid")"
rc="$(docker inspect -f '{{.State.ExitCode}}' "$cid")"
output="$(docker logs "$cid" 2>&1 || true)"
docker rm -f "$cid" >/dev/null 2>&1 || true
cid=""

if printf '%s\n' "$output" | grep -Eq 'ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|ERR_PACKAGE_PATH_NOT_EXPORTED|Cannot find package|Cannot find module|SyntaxError'; then
  echo "Module/syntax error detected in ${image_name} (status=${status}, rc=${rc}):" >&2
  printf "%s\n" "$output" >&2
  exit 1
fi

case "$image_name" in
  kb-rest-api|kb-mcp|kb-workflow)
    # Project-scoped base images intentionally fail closed with KB_PROJECT_UNKNOWN
    # when booted without a mounted project registry.
    if printf '%s\n' "$output" | grep -Eq 'Platform startup failed' && ! printf '%s\n' "$output" | grep -Eq 'KB_PROJECT_UNKNOWN'; then
      echo "Unexpected startup error detected in project-scoped image ${image_name} (status=${status}, rc=${rc}):" >&2
      printf "%s\n" "$output" >&2
      exit 1
    fi
    ;;
  *)
    if printf '%s\n' "$output" | grep -Eq 'KB_PROJECT_UNKNOWN|Platform startup failed'; then
      echo "Startup error detected in platform-scoped image ${image_name} (status=${status}, rc=${rc}):" >&2
      printf "%s\n" "$output" >&2
      exit 1
    fi
    if [ "$status" != "running" ]; then
      echo "Platform-scoped image ${image_name} exited unexpectedly (status=${status}, rc=${rc}):" >&2
      printf "%s\n" "$output" >&2
      exit 1
    fi
    ;;
esac

if [ "$status" != "running" ] && [ "$rc" -ne 0 ] && [ -z "$output" ]; then
  echo "Container ${image_name} exited unexpectedly with status=${status}, rc=${rc} and empty output" >&2
  exit 1
fi

echo "Smoke check passed for ${image_name} (status=${status}, rc=${rc})"
