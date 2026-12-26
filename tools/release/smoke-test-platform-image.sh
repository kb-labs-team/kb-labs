#!/usr/bin/env bash
set -euo pipefail

if [ "$#" -ne 2 ]; then
  echo "Usage: $0 <image-name> <image-ref>" >&2
  exit 2
fi

image_name="$1"
image_ref="$2"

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
set +e
output="$(timeout 4 docker run --rm --network none \
  -e NODE_ENV=production \
  -e GATEWAY_JWT_SECRET=smoke-test-jwt-secret-minimum-32-bytes \
  -e GATEWAY_INTERNAL_SECRET=smoke-test-internal-secret \
  -e GATEWAY_BOOTSTRAP_ADMIN_PASSWORD=smoke-test-password-123 \
  -e KB_STATE_DAEMON_DATA_ROOT=/tmp/state \
  -e KB_REGISTRY_URL=http://127.0.0.1:5071 \
  -e KB_STATE_DAEMON_URL=http://127.0.0.1:7777 \
  -e PORT=3000 \
  "$image_ref" 2>&1)"
rc=$?
set -e

if printf '%s\n' "$output" | grep -Eq 'ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|ERR_PACKAGE_PATH_NOT_EXPORTED|Cannot find package|Cannot find module|SyntaxError'; then
  echo "Module resolution/syntax error detected in ${image_name} (rc=${rc}):" >&2
  printf '%s\n' "$output" >&2
  exit 1
fi

if [ "$rc" -ne 0 ] && [ "$rc" -ne 124 ] && [ -z "$output" ]; then
  echo "Container ${image_name} exited unexpectedly with rc=${rc} and empty output" >&2
  exit 1
fi

echo "Smoke check passed for ${image_name} (rc=${rc})"
