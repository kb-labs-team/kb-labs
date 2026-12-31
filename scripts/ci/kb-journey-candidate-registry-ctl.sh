#!/usr/bin/env bash
set -euo pipefail

action="${1:-}"
: "${REG_TAR:?REG_TAR is required}"
: "${REG_WORK:?REG_WORK is required}"

HOSTS_MARKER="# kb-journey-live-gate"
PID_FILE="$REG_WORK/registry.pid"
CORP_PID_FILE="$REG_WORK/corp-registry.pid"
CORP_URL_FILE="$REG_WORK/corp-registry.url"
CORP_LOG_FILE="$REG_WORK/corp-reg-server.log"
ALIAS_FILE="$REG_WORK/hosts.alias"
URL_FILE="$REG_WORK/candidate-registry.url"
LOG_FILE="$REG_WORK/reg-server.log"

flush_dns_cache() {
  if [[ "$(uname -s)" == "Darwin" ]]; then
    sudo dscacheutil -flushcache >/dev/null 2>&1 || true
    sudo killall -HUP mDNSResponder >/dev/null 2>&1 || true
  fi
}

remove_hosts_alias() {
  local alias="$1"
  local tmp_hosts
  tmp_hosts="$(mktemp "${REG_WORK}/hosts.XXXXXX")"
  if python3 - "$alias" "$HOSTS_MARKER" > "$tmp_hosts" <<'PY'
import re, sys
alias, marker = sys.argv[1], sys.argv[2]
pattern = re.compile(rf'^\s*127\.0\.0\.1\s+{re.escape(alias)}\s+{re.escape(marker)}\s*$')
with open('/etc/hosts', 'r', encoding='utf-8') as fh:
    lines = [line for line in fh if not pattern.match(line)]
sys.stdout.write(''.join(lines))
PY
  then
    sudo tee /etc/hosts < "$tmp_hosts" >/dev/null
    flush_dns_cache
  fi
  rm -f "$tmp_hosts"
}

stop_pid_file() {
  local pf="$1"
  if [[ -f "$pf" ]]; then
    local pid
    pid="$(cat "$pf" 2>/dev/null || true)"
    if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
      kill "$pid" 2>/dev/null || true
      for _ in $(seq 1 20); do
        if ! kill -0 "$pid" 2>/dev/null; then
          break
        fi
        sleep 0.1
      done
      if kill -0 "$pid" 2>/dev/null; then
        kill -9 "$pid" 2>/dev/null || true
      fi
    fi
    rm -f "$pf"
  fi
}

stop_registry() {
  stop_pid_file "$PID_FILE"
  stop_pid_file "$CORP_PID_FILE"
  if [[ -f "$ALIAS_FILE" ]]; then
    local alias
    alias="$(cat "$ALIAS_FILE" 2>/dev/null || true)"
    if [[ -n "$alias" ]]; then
      remove_hosts_alias "$alias"
    fi
    rm -f "$ALIAS_FILE"
  fi
}

start_registry() {
  if [[ ! -f "$REG_TAR" ]]; then
    echo "No candidate registry archive at ${REG_TAR}; skipping shard registry startup."
    exit 0
  fi

  stop_registry
  rm -rf "$REG_WORK"
  mkdir -p "$REG_WORK"
  tar -C "$REG_WORK" -xf "$REG_TAR"

  local cfg_json="$REG_WORK/candidate-install-config.json"
  if [[ ! -f "$cfg_json" ]]; then
    echo "::error::candidate-install-config.json missing from ${REG_TAR}." >&2
    exit 1
  fi

  read_cfg_field() {
    node -e '
      const fs = require("node:fs");
      const data = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      const val = data[process.argv[2]];
      process.stdout.write(val === undefined || val === null ? "" : String(val));
    ' "$cfg_json" "$1"
  }

  local bind_port hosts_alias public_origin
  bind_port="$(read_cfg_field registryBindPort)"
  hosts_alias="$(read_cfg_field registryHostsAlias)"
  public_origin="$(read_cfg_field registryPublicOrigin)"
  bind_port="${bind_port:-0}"

  if [[ -n "$hosts_alias" ]]; then
    if [[ ! "$hosts_alias" =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$ ]] || [[ "$hosts_alias" == "localhost" ]]; then
      echo "::error::Refusing to modify /etc/hosts for unsafe alias '${hosts_alias}'." >&2
      exit 1
    fi
    local hosts_state
    hosts_state=$(python3 - "$hosts_alias" <<'PY'
import sys
alias = sys.argv[1].lower()
found_loopback = False
found_other = []
with open('/etc/hosts', 'r', encoding='utf-8') as fh:
    for raw in fh:
        line = raw.split('#', 1)[0].strip()
        if not line:
            continue
        parts = line.split()
        if len(parts) < 2:
            continue
        ip, hosts = parts[0], [h.lower() for h in parts[1:]]
        if alias in hosts:
            if ip == '127.0.0.1':
                found_loopback = True
            else:
                found_other.append(ip)
if found_other:
    print(f'conflict:{",".join(found_other)}')
elif found_loopback:
    print('present')
else:
    print('absent')
PY
)
    case "$hosts_state" in
      present)
        echo "/etc/hosts already maps ${hosts_alias} to 127.0.0.1; leaving it unchanged."
        ;;
      absent)
        echo "Mapping 127.0.0.1 ${hosts_alias} in /etc/hosts for shard candidate registry."
        printf '\n127.0.0.1 %s %s\n' "$hosts_alias" "$HOSTS_MARKER" | sudo tee -a /etc/hosts >/dev/null
        printf '%s' "$hosts_alias" > "$ALIAS_FILE"
        flush_dns_cache
        ;;
      conflict:*)
        echo "::error::/etc/hosts already maps '${hosts_alias}' to non-loopback address (${hosts_state#conflict:})." >&2
        exit 1
        ;;
    esac
  fi

  : > "$URL_FILE"
  if [[ -n "$public_origin" ]]; then
    KB_CANDIDATE_REGISTRY_PUBLIC_ORIGIN="$public_origin" \
      nohup node tools/release/candidate-package-registry.mjs \
        "$REG_WORK/e2e/packages" \
        "$REG_WORK/.journey/release/journey-candidate" \
        "$bind_port" \
        "${UPSTREAM_NPM_REGISTRY:-https://registry.npmjs.org}" </dev/null > "$URL_FILE" 2> "$LOG_FILE" &
  else
    nohup node tools/release/candidate-package-registry.mjs \
      "$REG_WORK/e2e/packages" \
      "$REG_WORK/.journey/release/journey-candidate" \
      "$bind_port" \
      "${UPSTREAM_NPM_REGISTRY:-https://registry.npmjs.org}" </dev/null > "$URL_FILE" 2> "$LOG_FILE" &
  fi
  local pid=$!
  printf '%s' "$pid" > "$PID_FILE"

  local announced=""
  for _ in $(seq 1 50); do
    if [[ -s "$URL_FILE" ]]; then
      announced="$(head -n1 "$URL_FILE" | tr -d '[:space:]')"
      break
    fi
    if ! kill -0 "$pid" 2>/dev/null; then
      echo "::error::candidate-package-registry.mjs exited prematurely." >&2
      cat "$LOG_FILE" >&2 || true
      stop_registry
      exit 1
    fi
    sleep 0.2
  done

  if [[ -z "$announced" ]]; then
    echo "::error::Timed out waiting for candidate-package-registry.mjs URL." >&2
    cat "$LOG_FILE" >&2 || true
    stop_registry
    exit 1
  fi
  if [[ -n "$public_origin" && "$announced" != "$public_origin" ]]; then
    echo "::error::candidate-package-registry.mjs announced '${announced}', expected '${public_origin}'." >&2
    stop_registry
    exit 1
  fi
  if [[ -n "${GITHUB_ENV:-}" ]]; then
    printf 'KB_TEST_REGISTRY_URL=%s\n' "$announced" >> "$GITHUB_ENV"
  fi
  echo "Candidate registry ready at ${announced} (pid=${pid})"

  # Query @kb-labs/commit metadata and export version + integrity for plugin isolation/registry journeys.
  local commit_meta
  if commit_meta="$(node -e '
    const url = process.argv[1].replace(/\/+$/, "") + "/@kb-labs%2fcommit";
    fetch(url).then(async (res) => {
      if (!res.ok) {
        process.stderr.write(`HTTP ${res.status} querying ${url}\n`);
        process.exit(1);
      }
      const doc = await res.json();
      const versions = doc && typeof doc.versions === "object" && doc.versions ? doc.versions : {};
      const ver = (doc && doc["dist-tags"] && doc["dist-tags"].latest) || Object.keys(versions).at(-1) || "";
      const integrity = ver && versions[ver] && versions[ver].dist && versions[ver].dist.integrity || "";
      if (!ver) {
        process.stderr.write(`No version found in ${url}\n`);
        process.exit(1);
      }
      process.stdout.write(`${ver}\n${integrity}\n`);
    }).catch((err) => {
      process.stderr.write(`${err?.message || err}\n`);
      process.exit(1);
    });
  ' "$announced" 2>"$REG_WORK/commit-meta.err")"; then
    local commit_version commit_integrity
    commit_version="$(printf '%s\n' "$commit_meta" | sed -n '1p')"
    commit_integrity="$(printf '%s\n' "$commit_meta" | sed -n '2p')"
    echo "Resolved @kb-labs/commit metadata: version=${commit_version} integrity=${commit_integrity:+present}"
    if [[ -n "${GITHUB_ENV:-}" ]]; then
      printf 'KB_CANDIDATE_COMMIT_VERSION=%s\n' "$commit_version" >> "$GITHUB_ENV"
      if [[ -n "$commit_integrity" ]]; then
        printf 'KB_CANDIDATE_COMMIT_INTEGRITY=%s\n' "$commit_integrity" >> "$GITHUB_ENV"
      fi
    fi
  else
    echo "::warning::Could not resolve @kb-labs/commit metadata from ${announced}: $(cat "$REG_WORK/commit-meta.err" 2>/dev/null || true)"
  fi

  # Optional second loopback npm registry for marketplace multi-registry journeys (KB_JOURNEY_CORP_REGISTRY_URL).
  if [[ "${START_CORP_REGISTRY:-}" == "1" ]]; then
    : > "$CORP_URL_FILE"
    nohup node tools/release/candidate-package-registry.mjs \
      "$REG_WORK/e2e/packages" \
      "$REG_WORK/.journey/release/journey-candidate" \
      "0" \
      "${UPSTREAM_NPM_REGISTRY:-https://registry.npmjs.org}" </dev/null > "$CORP_URL_FILE" 2> "$CORP_LOG_FILE" &
    local corp_pid=$!
    printf '%s' "$corp_pid" > "$CORP_PID_FILE"
    local corp_announced=""
    for _ in $(seq 1 50); do
      if [[ -s "$CORP_URL_FILE" ]]; then
        corp_announced="$(head -n1 "$CORP_URL_FILE" | tr -d '[:space:]')"
        break
      fi
      if ! kill -0 "$corp_pid" 2>/dev/null; then
        echo "::error::corp candidate-package-registry.mjs exited prematurely." >&2
        cat "$CORP_LOG_FILE" >&2 || true
        stop_registry
        exit 1
      fi
      sleep 0.2
    done
    if [[ -z "$corp_announced" ]]; then
      echo "::error::Timed out waiting for corp candidate-package-registry.mjs URL." >&2
      cat "$CORP_LOG_FILE" >&2 || true
      stop_registry
      exit 1
    fi
    if [[ -n "${GITHUB_ENV:-}" ]]; then
      printf 'KB_JOURNEY_CORP_REGISTRY_URL=%s\n' "$corp_announced" >> "$GITHUB_ENV"
    fi
    echo "Corporate candidate registry ready at ${corp_announced} (pid=${corp_pid})"
  fi
}

case "$action" in
  start) start_registry ;;
  stop) stop_registry ;;
  *)
    echo "Usage: $0 <start|stop>" >&2
    exit 2
    ;;
esac
