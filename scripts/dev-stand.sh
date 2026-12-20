#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CALLER_DIR="$PWD"
CONFIG=".kb/devservices.stand.yaml"
ACTION="${1:-setup}"
if (($# > 0)); then shift; fi

usage() {
  cat <<'EOF'
Usage: scripts/dev-stand.sh [setup|start|restart|stop|status|logs|kb] [--net-offset N] [--full] [args...]

  setup   Install frozen dependencies, build Go tools and the stand runtime package
          closure (core stand targets, configured adapters, enabled local plugins;
          kb-devkit expands transitive workspace deps automatically), then start.
          Pass --full to build the entire workspace instead. This is the default action.
  start   Start without reinstalling or rebuilding.
  restart Restart stand services.
  stop    Stop the stand.
  status  Show stand service status.
  logs    Show service logs; accepts kb-dev logs arguments such as `host` or `--all`.
  kb      Run this workspace's CLI with the stand registry and the caller's project directory.

The offset defaults to KB_DEV_STAND_NET_OFFSET or 0.
EOF
}

OFFSET="${KB_DEV_STAND_NET_OFFSET:-0}"
OFFSET_EXPLICIT=0
FULL_BUILD=0
if [[ -n "${KB_DEV_STAND_NET_OFFSET:-}" ]]; then OFFSET_EXPLICIT=1; fi
ARGS=()
while (($# > 0)); do
  case "$1" in
    --net-offset)
      if (($# < 2)); then
        echo "dev-stand: --net-offset requires an integer" >&2
        exit 2
      fi
      OFFSET="$2"
      OFFSET_EXPLICIT=1
      shift 2
      ;;
    --net-offset=*)
      OFFSET="${1#*=}"
      OFFSET_EXPLICIT=1
      shift
      ;;
    --full)
      if [[ "$ACTION" == "setup" ]]; then
        FULL_BUILD=1
        shift
        continue
      fi
      ARGS+=("$1")
      shift
      ;;
    -h|--help)
      if [[ "$ACTION" == "kb" ]]; then
        ARGS+=("$1")
        shift
        continue
      fi
      usage
      exit 0
      ;;
    *)
      ARGS+=("$1")
      shift
      ;;
  esac
done

if [[ ! "$OFFSET" =~ ^-?[0-9]+$ ]]; then
  echo "dev-stand: network offset must be an integer, got: $OFFSET" >&2
  exit 2
fi

if [[ "$ACTION" == "-h" || "$ACTION" == "--help" ]]; then
  usage
  exit 0
fi

case "$ACTION" in
  setup|start|restart|stop|status|logs|kb) ;;
  *)
    echo "dev-stand: unknown action '$ACTION' (expected setup, start, stop, or status)" >&2
    exit 2
    ;;
esac

if [[ ! -f "$ROOT/$CONFIG" ]]; then
  echo "dev-stand: missing $CONFIG; prepare the developer stand config first" >&2
  exit 1
fi

if [[ "$ACTION" == "kb" ]]; then
  if ((OFFSET_EXPLICIT == 0)) && [[ -f "$ROOT/.kb/tmp/stand/host.pid" ]]; then
    STORED_OFFSET="$(node -e 'try { const data = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")); if (Number.isInteger(data.netOffset)) process.stdout.write(String(data.netOffset)); } catch {}' "$ROOT/.kb/tmp/stand/host.pid")"
    if [[ "$STORED_OFFSET" =~ ^-?[0-9]+$ ]]; then OFFSET="$STORED_OFFSET"; fi
  fi

  CLI="$ROOT/cli/bin/dist/bin.js"
  if [[ ! -f "$CLI" ]]; then
    echo "dev-stand: workspace CLI is not built; run scripts/dev-stand.sh setup first" >&2
    exit 1
  fi

  # Resolve the current project from the caller's working directory, while
  # keeping CLI state and Gateway discovery inside this development stand.
  export KB_HOME="$ROOT/.kb/dev-stand/home"
  export KB_PLATFORM_ROOT="$ROOT"
  unset KB_PROJECT_ROOT
  export GATEWAY_PORT="$((4000 + OFFSET))"
  export GATEWAY_HOST="127.0.0.1"
  cd "$CALLER_DIR"
  exec node "$CLI" "${ARGS[@]}"
fi

cd "$ROOT"
case "$ACTION" in
  setup)
    if ((${#ARGS[@]} > 0)); then
      echo "dev-stand: setup does not accept additional argument(s): ${ARGS[*]}" >&2
      exit 2
    fi
    corepack pnpm install --frozen-lockfile
    ./bootstrap.sh
    if ((FULL_BUILD == 1)); then
      ./tools/kb-devkit/kb-devkit run build
    else
      STAND_PACKAGES="$(node "$ROOT/scripts/dev-stand-packages.mjs")"
      if [[ -z "$STAND_PACKAGES" ]]; then
        echo "dev-stand: resolved empty stand package list; run scripts/dev-stand.sh setup --full or check workspace config" >&2
        exit 1
      fi
      ./tools/kb-devkit/kb-devkit run build --packages "$STAND_PACKAGES"
    fi
    ./tools/kb-dev/kb-dev start --config "$CONFIG" --net-offset "$OFFSET"
    ;;
  start|restart|stop|status|logs)
    if ((${#ARGS[@]} > 0)); then
      ./tools/kb-dev/kb-dev "$ACTION" --config "$CONFIG" --net-offset "$OFFSET" "${ARGS[@]}"
    else
      ./tools/kb-dev/kb-dev "$ACTION" --config "$CONFIG" --net-offset "$OFFSET"
    fi
    ;;
  *)
    echo "dev-stand: unknown action '$ACTION' (expected setup, start, restart, stop, status, or logs)" >&2
    exit 2
    ;;
esac
