#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CALLER_DIR="$PWD"
CONFIG=".kb/devservices.stand.yaml"
ACTION="${1:-setup}"
if (($# > 0)); then shift; fi

shell_quote() {
  local s="$1"
  s="${s//\'/\'\\\'\'}"
  printf "'%s'" "$s"
}

resolve_dev_secrets_file() {
  if [[ -n "${KB_SECRETS_FILE:-}" && -f "$KB_SECRETS_FILE" ]]; then
    printf '%s\n' "$KB_SECRETS_FILE"
    return 0
  fi

  local candidate
  candidate="$(dirname "$ROOT")/kb-labs-infra/secrets/local-workspace.enc.yaml"
  if [[ -f "$candidate" ]]; then
    printf '%s\n' "$candidate"
    return 0
  fi

  local common_dir main_root
  common_dir="$(git -C "$ROOT" rev-parse --git-common-dir 2>/dev/null || true)"
  if [[ -n "$common_dir" ]]; then
    if main_root="$(cd "$ROOT" && cd "$common_dir/.." && pwd 2>/dev/null)"; then
      candidate="$(dirname "$main_root")/kb-labs-infra/secrets/local-workspace.enc.yaml"
      if [[ -f "$candidate" ]]; then
        printf '%s\n' "$candidate"
        return 0
      fi
    fi
  fi

  return 1
}

run_with_dev_secrets() {
  local use_exec=0
  if [[ "${1:-}" == "--exec" ]]; then
    use_exec=1
    shift
  fi

  local age_key secrets_file=""
  age_key="${SOPS_AGE_KEY_FILE:-${HOME}/.config/sops/age/dev.txt}"

  if [[ "${KB_SECRETS_DISABLE:-0}" != "1" ]] &&
    command -v sops >/dev/null 2>&1 &&
    [[ -f "$age_key" ]] &&
    secrets_file="$(resolve_dev_secrets_file)"; then
    local cmd_str="" arg quoted
    for arg in "$@"; do
      quoted="$(shell_quote "$arg")"
      cmd_str="${cmd_str:+${cmd_str} }${quoted}"
    done
    if ((use_exec == 1)); then
      exec env "SOPS_AGE_KEY_FILE=${age_key}" sops exec-env "$secrets_file" "$cmd_str"
    else
      env "SOPS_AGE_KEY_FILE=${age_key}" sops exec-env "$secrets_file" "$cmd_str"
    fi
    return
  fi

  if ((use_exec == 1)); then
    exec "$@"
  else
    "$@"
  fi
}

OFFSET="${KB_DEV_STAND_NET_OFFSET:-0}"
OFFSET_EXPLICIT=0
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
    -h|--help)
      if [[ "$ACTION" == "kb" ]]; then
        ARGS+=("$1")
        shift
        continue
      fi
      cat <<'EOF'
Usage: scripts/dev-stand.sh [setup|start|restart|stop|status|logs|kb] [--net-offset N] [args...]

  setup   Install frozen dependencies, build Go tools and workspace, then start.
          This is the default action.
  start   Start without reinstalling or rebuilding.
  restart Restart stand services.
  stop    Stop the stand.
  status  Show stand service status.
  logs    Show service logs; accepts kb-dev logs arguments such as `host` or `--all`.
  kb      Run this workspace's CLI with the stand registry and the caller's project directory.

The offset defaults to KB_DEV_STAND_NET_OFFSET or 0.
EOF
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
  cat <<'EOF'
Usage: scripts/dev-stand.sh [setup|start|restart|stop|status|logs|kb] [--net-offset N] [args...]

  setup   Install frozen dependencies, build Go tools and workspace, then start.
          This is the default action.
  start   Start without reinstalling or rebuilding.
  restart Restart stand services.
  stop    Stop the stand.
  status  Show stand service status.
  logs    Show service logs; accepts kb-dev logs arguments such as `host` or `--all`.
  kb      Run this workspace's CLI with the stand registry and the caller's project directory.

The offset defaults to KB_DEV_STAND_NET_OFFSET or 0.
EOF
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
  run_with_dev_secrets --exec node "$CLI" "${ARGS[@]}"
fi

cd "$ROOT"
case "$ACTION" in
  setup)
    if ((${#ARGS[@]} > 0)); then
      echo "dev-stand: setup does not accept additional kb-dev arguments" >&2
      exit 2
    fi
    corepack pnpm install --frozen-lockfile
    ./bootstrap.sh
    ./tools/kb-devkit/kb-devkit run build
    run_with_dev_secrets ./tools/kb-dev/kb-dev start --config "$CONFIG" --net-offset "$OFFSET"
    ;;
  start|restart)
    if ((${#ARGS[@]} > 0)); then
      run_with_dev_secrets ./tools/kb-dev/kb-dev "$ACTION" --config "$CONFIG" --net-offset "$OFFSET" "${ARGS[@]}"
    else
      run_with_dev_secrets ./tools/kb-dev/kb-dev "$ACTION" --config "$CONFIG" --net-offset "$OFFSET"
    fi
    ;;
  stop|status|logs)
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
