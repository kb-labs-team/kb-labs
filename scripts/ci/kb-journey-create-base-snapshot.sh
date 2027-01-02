#!/usr/bin/env bash
set -euo pipefail

: "${BIN_DIR:?BIN_DIR is required}"
: "${CANDIDATE_DIR:?CANDIDATE_DIR is required}"
: "${SNAP_WORK:?SNAP_WORK is required}"
: "${SNAP_TAR:?SNAP_TAR is required}"

chmod +x "$BIN_DIR/kb-journey" "$BIN_DIR/kb-create"
rm -rf "$SNAP_WORK" "$SNAP_TAR"
mkdir -p "$SNAP_WORK"

if [[ ! -d "$CANDIDATE_DIR" ]] || [[ -z "$(ls -A "$CANDIDATE_DIR")" ]]; then
  echo "::error::Downloaded candidate_artifact directory '${CANDIDATE_DIR}' is missing or empty." >&2
  exit 1
fi

CANDIDATE_ROOT="$CANDIDATE_DIR"
entry_count=$(find "$CANDIDATE_DIR" -mindepth 1 -maxdepth 1 | wc -l | tr -d ' ')
if [[ "$entry_count" -eq 1 ]]; then
  single_entry=$(find "$CANDIDATE_DIR" -mindepth 1 -maxdepth 1)
  case "$single_entry" in
    *.tar.zst)
      CANDIDATE_ROOT="$SNAP_WORK/extracted-candidate"
      mkdir -p "$CANDIDATE_ROOT"
      zstd -d -c "$single_entry" | tar -C "$CANDIDATE_ROOT" -xf -
      ;;
    *.tar.gz|*.tgz)
      CANDIDATE_ROOT="$SNAP_WORK/extracted-candidate"
      mkdir -p "$CANDIDATE_ROOT"
      tar -C "$CANDIDATE_ROOT" -xzf "$single_entry"
      ;;
    *.tar)
      CANDIDATE_ROOT="$SNAP_WORK/extracted-candidate"
      mkdir -p "$CANDIDATE_ROOT"
      tar -C "$CANDIDATE_ROOT" -xf "$single_entry"
      ;;
  esac
fi

SNAPSHOT_SRC="$CANDIDATE_ROOT"
INDEX_PATH="$CANDIDATE_ROOT/.journey/release/journey-candidate/release-index.json"
if [[ -f "$INDEX_PATH" ]]; then
  INSTALLED_ROOT="$SNAP_WORK/installed"
  mkdir -p "$INSTALLED_ROOT"
  BIN_SERVER_PID=""
  REG_SERVER_PID=""
  HOSTS_ALIAS_ADDED=""
  HOSTS_MARKER="# kb-journey-live-gate"
  REG_URL_FILE="$SNAP_WORK/candidate-registry.url"

  flush_dns_cache() {
    if [[ "$(uname -s)" == "Darwin" ]]; then
      sudo dscacheutil -flushcache >/dev/null 2>&1 || true
      sudo killall -HUP mDNSResponder >/dev/null 2>&1 || true
    fi
  }

  cleanup_servers() {
    if [[ -n "${REG_SERVER_PID:-}" ]] && kill -0 "$REG_SERVER_PID" 2>/dev/null; then
      kill "$REG_SERVER_PID" 2>/dev/null || true
      wait "$REG_SERVER_PID" 2>/dev/null || true
    fi
    if [[ -n "${BIN_SERVER_PID:-}" ]] && kill -0 "$BIN_SERVER_PID" 2>/dev/null; then
      kill "$BIN_SERVER_PID" 2>/dev/null || true
      wait "$BIN_SERVER_PID" 2>/dev/null || true
    fi
    if [[ -n "${HOSTS_ALIAS_ADDED:-}" ]]; then
      local tmp_hosts
      tmp_hosts="$(mktemp "${SNAP_WORK}/hosts.XXXXXX")"
      if python3 - "$HOSTS_ALIAS_ADDED" "$HOSTS_MARKER" > "$tmp_hosts" <<'PY'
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
      HOSTS_ALIAS_ADDED=""
    fi
  }
  trap cleanup_servers EXIT

  INSTALL_CFG_JSON="$SNAP_WORK/candidate-install-config.json"
  node scripts/ci/kb-journey-prepare-snapshot.mjs candidate-install-config \
    --index "$INDEX_PATH" \
    --format json > "$INSTALL_CFG_JSON"

  read_cfg_field() {
    node -e '
      const fs = require("node:fs");
      const data = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      const val = data[process.argv[2]];
      process.stdout.write(val === undefined || val === null ? "" : String(val));
    ' "$INSTALL_CFG_JSON" "$1"
  }

  PINNED_MARKETPLACE_URL="$(read_cfg_field marketplaceNpmUrl)"
  REGISTRY_BIND_PORT="$(read_cfg_field registryBindPort)"
  REGISTRY_HOSTS_ALIAS="$(read_cfg_field registryHostsAlias)"
  REGISTRY_PUBLIC_ORIGIN="$(read_cfg_field registryPublicOrigin)"
  PLATFORM_CHANNEL="$(read_cfg_field platformChannel)"
  PLATFORM_CHANNEL="${PLATFORM_CHANNEL:-stable}"
  REGISTRY_BIND_PORT="${REGISTRY_BIND_PORT:-0}"

  if [[ -n "$PINNED_MARKETPLACE_URL" && -z "$REGISTRY_PUBLIC_ORIGIN" ]]; then
    echo "::error::Candidate release-index.json pins Marketplace npm source '${PINNED_MARKETPLACE_URL}', which cannot be safely served via loopback candidate-package-registry.mjs." >&2
    exit 1
  fi

  if [[ -n "$REGISTRY_HOSTS_ALIAS" ]]; then
    if [[ ! "$REGISTRY_HOSTS_ALIAS" =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$ ]] || [[ "$REGISTRY_HOSTS_ALIAS" == "localhost" ]]; then
      echo "::error::Refusing to modify /etc/hosts for unsafe alias '${REGISTRY_HOSTS_ALIAS}'." >&2
      exit 1
    fi
    hosts_state=$(python3 - "$REGISTRY_HOSTS_ALIAS" <<'PY'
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
        echo "/etc/hosts already maps ${REGISTRY_HOSTS_ALIAS} to 127.0.0.1; leaving it unchanged."
        ;;
      absent)
        echo "Mapping 127.0.0.1 ${REGISTRY_HOSTS_ALIAS} in /etc/hosts for sealed candidate pin matching."
        printf '\n127.0.0.1 %s %s\n' "$REGISTRY_HOSTS_ALIAS" "$HOSTS_MARKER" | sudo tee -a /etc/hosts >/dev/null
        HOSTS_ALIAS_ADDED="$REGISTRY_HOSTS_ALIAS"
        flush_dns_cache
        ;;
      conflict:*)
        echo "::error::/etc/hosts already maps '${REGISTRY_HOSTS_ALIAS}' to non-loopback address (${hosts_state#conflict:})." >&2
        exit 1
        ;;
    esac
  fi

  BIN_PORT=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()')
  python3 -m http.server "$BIN_PORT" --bind 127.0.0.1 --directory "$CANDIDATE_ROOT/.journey/release" > "$SNAP_WORK/bin-server.log" 2>&1 &
  BIN_SERVER_PID=$!

  : > "$REG_URL_FILE"
  if [[ -n "$REGISTRY_PUBLIC_ORIGIN" ]]; then
    KB_CANDIDATE_REGISTRY_PUBLIC_ORIGIN="$REGISTRY_PUBLIC_ORIGIN" \
      node tools/release/candidate-package-registry.mjs \
        "$CANDIDATE_ROOT/e2e/packages" \
        "$CANDIDATE_ROOT/.journey/release/journey-candidate" \
        "$REGISTRY_BIND_PORT" \
        "${UPSTREAM_NPM_REGISTRY:-https://registry.npmjs.org}" > "$REG_URL_FILE" 2> "$SNAP_WORK/reg-server.log" &
  else
    node tools/release/candidate-package-registry.mjs \
      "$CANDIDATE_ROOT/e2e/packages" \
      "$CANDIDATE_ROOT/.journey/release/journey-candidate" \
      "$REGISTRY_BIND_PORT" \
      "${UPSTREAM_NPM_REGISTRY:-https://registry.npmjs.org}" > "$REG_URL_FILE" 2> "$SNAP_WORK/reg-server.log" &
  fi
  REG_SERVER_PID=$!

  CANDIDATE_REGISTRY_URL=""
  for _ in $(seq 1 50); do
    if [[ -s "$REG_URL_FILE" ]]; then
      CANDIDATE_REGISTRY_URL=$(head -n1 "$REG_URL_FILE" | tr -d '[:space:]')
      break
    fi
    if ! kill -0 "$REG_SERVER_PID" 2>/dev/null; then
      echo "::error::candidate-package-registry.mjs exited prematurely." >&2
      cat "$SNAP_WORK/reg-server.log" >&2 || true
      exit 1
    fi
    sleep 0.2
  done
  if [[ -z "$CANDIDATE_REGISTRY_URL" ]]; then
    echo "::error::Timed out waiting for candidate-package-registry.mjs URL." >&2
    cat "$SNAP_WORK/reg-server.log" >&2 || true
    exit 1
  fi
  if [[ -n "$REGISTRY_PUBLIC_ORIGIN" && "$CANDIDATE_REGISTRY_URL" != "$REGISTRY_PUBLIC_ORIGIN" ]]; then
    echo "::error::candidate-package-registry.mjs announced '${CANDIDATE_REGISTRY_URL}', expected '${REGISTRY_PUBLIC_ORIGIN}'." >&2
    exit 1
  fi

  install_args=(
    install --json
    --index "$INDEX_PATH"
    --platform-root "$INSTALLED_ROOT"
    --platform-channel "$PLATFORM_CHANNEL"
    --service-profile default
    --components workflow,mcp,studio
    --scenario explore
    --gateway-url "http://127.0.0.1:4000"
    --registry "$CANDIDATE_REGISTRY_URL"
    --binary-source "http://127.0.0.1:${BIN_PORT}"
  )
  if [[ -n "$PINNED_MARKETPLACE_URL" ]]; then
    install_args+=(--marketplace-npm-url "$PINNED_MARKETPLACE_URL")
  fi

  echo "Installing candidate bundle via kb-create (channel=${PLATFORM_CHANNEL}, registry=${CANDIDATE_REGISTRY_URL}, marketplace-npm-url=${PINNED_MARKETPLACE_URL:-<unset>}, binary-source=http://127.0.0.1:${BIN_PORT})"
  "$BIN_DIR/kb-create" "${install_args[@]}"

  test -f "$INSTALLED_ROOT/current/.kb/v2/receipt.json"

  SNAP_KB_BIN="$INSTALLED_ROOT/bin/kb"
  if [[ ! -x "$SNAP_KB_BIN" ]]; then
    SNAP_KB_BIN="$INSTALLED_ROOT/current/.kb/v2/bin/kb"
  fi
  if [[ -x "$SNAP_KB_BIN" ]]; then
    for preinstalled_pkg in "@kb-labs/commit" "@kb-labs/workflow-studio"; do
      echo "Granting platform-scoped trust to preinstalled explore plugin ${preinstalled_pkg}"
      KB_PLATFORM_ROOT="$INSTALLED_ROOT" "$SNAP_KB_BIN" marketplace trust grant "$preinstalled_pkg" --scope platform --json
    done
  else
    echo "::error::Installed kb CLI not found under '${INSTALLED_ROOT}' to grant trust for preinstalled explore plugins." >&2
    exit 1
  fi

  "$BIN_DIR/kb-create" stop --platform-root "$INSTALLED_ROOT" --json >/dev/null 2>&1 || true
  if [[ -n "${CANDIDATE_REG_TAR:-}" ]]; then
    echo "Packaging compact candidate registry bundle into ${CANDIDATE_REG_TAR}"
    reg_stage="$SNAP_WORK/candidate-registry-stage"
    rm -rf "$reg_stage"
    mkdir -p "$reg_stage/e2e" "$reg_stage/.journey/release"
    if [[ -d "$CANDIDATE_ROOT/e2e/packages" ]]; then
      cp -R "$CANDIDATE_ROOT/e2e/packages" "$reg_stage/e2e/packages"
    fi
    if [[ -d "$CANDIDATE_ROOT/.journey/release/journey-candidate" ]]; then
      cp -R "$CANDIDATE_ROOT/.journey/release/journey-candidate" "$reg_stage/.journey/release/journey-candidate"
    fi
    cp "$INSTALL_CFG_JSON" "$reg_stage/candidate-install-config.json"
    tar -C "$reg_stage" -cf "$CANDIDATE_REG_TAR" .
    rm -rf "$reg_stage"
    ls -lh "$CANDIDATE_REG_TAR"
  fi

  SNAPSHOT_SRC="$INSTALLED_ROOT"
  cleanup_servers
  trap - EXIT
elif [[ -f "$CANDIDATE_ROOT/release-index.json" && -d "$CANDIDATE_ROOT/npm" ]]; then
  if [[ -z "${MARKETPLACE_DIR:-}" ]] || [[ ! -d "$MARKETPLACE_DIR" ]]; then
    echo "::error::release-candidate-* bundle layout requires MARKETPLACE_DIR pointing to the matching marketplace-candidate-* artifact." >&2
    exit 1
  fi
  if ! compgen -G "$MARKETPLACE_DIR/*.tgz" > /dev/null; then
    echo "::error::MARKETPLACE_DIR '${MARKETPLACE_DIR}' contains no Marketplace *.tgz tarballs." >&2
    exit 1
  fi

  INSTALLED_ROOT="$SNAP_WORK/installed"
  RC_PACKAGES="$SNAP_WORK/rc-packages"
  RC_CANDIDATE="$SNAP_WORK/rc-candidate"
  REG_URL_FILE="$SNAP_WORK/candidate-registry.url"
  BIN_SERVER_PID=""
  REG_SERVER_PID=""

  mkdir -p "$INSTALLED_ROOT" "$RC_PACKAGES" "$RC_CANDIDATE"
  cp "$CANDIDATE_ROOT/npm/"*.tgz "$RC_PACKAGES/"
  cp "$MARKETPLACE_DIR/"*.tgz "$RC_PACKAGES/"
  cp "$CANDIDATE_ROOT/release-index.json" "$RC_CANDIDATE/release-index.json"
  if [[ -f "$CANDIDATE_ROOT/binary-manifest.json" ]]; then
    cp "$CANDIDATE_ROOT/binary-manifest.json" "$RC_CANDIDATE/binary-manifest.json"
  fi
  if [[ -d "$CANDIDATE_ROOT/binaries" ]]; then
    cp -R "$CANDIDATE_ROOT/binaries" "$RC_CANDIDATE/binaries"
  fi

  cleanup_rc_servers() {
    if [[ -n "${REG_SERVER_PID:-}" ]] && kill -0 "$REG_SERVER_PID" 2>/dev/null; then
      kill "$REG_SERVER_PID" 2>/dev/null || true
      wait "$REG_SERVER_PID" 2>/dev/null || true
    fi
    if [[ -n "${BIN_SERVER_PID:-}" ]] && kill -0 "$BIN_SERVER_PID" 2>/dev/null; then
      kill "$BIN_SERVER_PID" 2>/dev/null || true
      wait "$BIN_SERVER_PID" 2>/dev/null || true
    fi
  }
  trap cleanup_rc_servers EXIT

  BIN_SRC_DIR="$CANDIDATE_ROOT"
  if [[ -d "$CANDIDATE_ROOT/binaries" ]]; then
    BIN_SRC_DIR="$CANDIDATE_ROOT/binaries"
  fi
  BIN_SERVE_DIR="$SNAP_WORK/bin-serve"
  rm -rf "$BIN_SERVE_DIR"
  mkdir -p "$BIN_SERVE_DIR"
  node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const [srcDir, indexPath, serveDir] = process.argv.slice(1);
    const safeName = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
    const files = new Map();
    for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
      if ((entry.isFile() || entry.isSymbolicLink()) && safeName.test(entry.name)) {
        files.set(entry.name, path.join(srcDir, entry.name));
      }
    }
    const artifactsPath = path.join(srcDir, "artifacts.json");
    if (fs.existsSync(artifactsPath)) {
      const artifacts = JSON.parse(fs.readFileSync(artifactsPath, "utf8"));
      for (const item of Array.isArray(artifacts) ? artifacts : []) {
        if (!item || item.internal_type !== 2 || typeof item.name !== "string" || typeof item.path !== "string") continue;
        if (!safeName.test(item.name)) continue;
        const rel = item.path.replace(/^dist\//, "");
        const target = path.resolve(srcDir, rel);
        if (!target.startsWith(path.resolve(srcDir) + path.sep)) continue;
        if (fs.existsSync(target) && fs.statSync(target).isFile()) {
          files.set(item.name, target);
        }
      }
    }
    const index = JSON.parse(fs.readFileSync(indexPath, "utf8"));
    const tags = new Set();
    const visit = (node) => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) { for (const item of node) visit(item); return; }
      if (typeof node.url === "string") {
        const match = node.url.match(/\/([^/]+-binaries)\/[^/]+$/);
        if (match && match[1] && safeName.test(match[1])) tags.add(match[1]);
      }
      for (const val of Object.values(node)) visit(val);
    };
    visit(index);
    const link = (target, dest) => {
      if (fs.existsSync(dest)) return;
      fs.symlinkSync(target, dest);
    };
    for (const [name, target] of files) link(target, path.join(serveDir, name));
    for (const tag of tags) {
      const tagDir = path.join(serveDir, tag);
      fs.mkdirSync(tagDir, { recursive: true });
      for (const [name, target] of files) link(target, path.join(tagDir, name));
    }
  ' "$BIN_SRC_DIR" "$CANDIDATE_ROOT/release-index.json" "$BIN_SERVE_DIR"
  BIN_PORT=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()')
  python3 -m http.server "$BIN_PORT" --bind 127.0.0.1 --directory "$BIN_SERVE_DIR" > "$SNAP_WORK/bin-server.log" 2>&1 &
  BIN_SERVER_PID=$!

  : > "$REG_URL_FILE"
  node tools/release/candidate-package-registry.mjs \
    "$RC_PACKAGES" \
    "$RC_CANDIDATE" \
    0 \
    "${UPSTREAM_NPM_REGISTRY:-https://registry.npmjs.org}" > "$REG_URL_FILE" 2> "$SNAP_WORK/reg-server.log" &
  REG_SERVER_PID=$!

  CANDIDATE_REGISTRY_URL=""
  for _ in $(seq 1 50); do
    if [[ -s "$REG_URL_FILE" ]]; then
      CANDIDATE_REGISTRY_URL=$(head -n1 "$REG_URL_FILE" | tr -d '[:space:]')
      break
    fi
    if ! kill -0 "$REG_SERVER_PID" 2>/dev/null; then
      echo "::error::candidate-package-registry.mjs exited prematurely." >&2
      cat "$SNAP_WORK/reg-server.log" >&2 || true
      exit 1
    fi
    sleep 0.2
  done
  if [[ -z "$CANDIDATE_REGISTRY_URL" ]]; then
    echo "::error::Timed out waiting for candidate-package-registry.mjs URL." >&2
    cat "$SNAP_WORK/reg-server.log" >&2 || true
    exit 1
  fi

  RC_INSTALL_CFG_ARGS=(
    scripts/ci/kb-journey-prepare-snapshot.mjs
    candidate-install-config
    --index "$CANDIDATE_ROOT/release-index.json"
    --format json
  )
  if [[ -f "$CANDIDATE_ROOT/provenance.json" ]]; then
    RC_INSTALL_CFG_ARGS+=(--provenance "$CANDIDATE_ROOT/provenance.json")
  fi
  RC_INSTALL_CFG_JSON="$SNAP_WORK/rc-candidate-install-config.json"
  node "${RC_INSTALL_CFG_ARGS[@]}" > "$RC_INSTALL_CFG_JSON"
  PLATFORM_CHANNEL=$(node -e '
    const fs = require("node:fs");
    const data = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    process.stdout.write(typeof data.platformChannel === "string" && data.platformChannel ? data.platformChannel : "stable");
  ' "$RC_INSTALL_CFG_JSON")

  echo "Planning release-candidate bundle via kb-create (channel=${PLATFORM_CHANNEL}, registry=${CANDIDATE_REGISTRY_URL}, binary-source=http://127.0.0.1:${BIN_PORT})"
  RC_PLAN_JSON="$SNAP_WORK/rc-plan.json"
  RC_INSTALL_REQUEST_JSON="$SNAP_WORK/rc-install-request.json"
  "$BIN_DIR/kb-create" \
    plan --json \
    --index "$CANDIDATE_ROOT/release-index.json" \
    --platform-root "$INSTALLED_ROOT" \
    --platform-channel "$PLATFORM_CHANNEL" \
    --service-profile default \
    --components workflow,mcp,studio \
    --scenario explore \
    --gateway-url "http://127.0.0.1:4000" \
    --registry "$CANDIDATE_REGISTRY_URL" \
    --binary-source "http://127.0.0.1:${BIN_PORT}" > "$RC_PLAN_JSON"

  node scripts/ci/kb-journey-prepare-snapshot.mjs build-npm-only-install-request \
    --plan "$RC_PLAN_JSON" \
    --npm-url "$CANDIDATE_REGISTRY_URL" \
    --out "$RC_INSTALL_REQUEST_JSON"

  echo "Installing release-candidate bundle via kb-create (channel=${PLATFORM_CHANNEL}, registry=${CANDIDATE_REGISTRY_URL}, binary-source=http://127.0.0.1:${BIN_PORT})"
  "$BIN_DIR/kb-create" \
    install --json \
    --index "$CANDIDATE_ROOT/release-index.json" \
    --input "$RC_INSTALL_REQUEST_JSON" \
    --registry "$CANDIDATE_REGISTRY_URL" \
    --binary-source "http://127.0.0.1:${BIN_PORT}"

  test -f "$INSTALLED_ROOT/current/.kb/v2/receipt.json"
  "$BIN_DIR/kb-create" stop --platform-root "$INSTALLED_ROOT" --json >/dev/null 2>&1 || true
  node scripts/ci/kb-journey-prepare-snapshot.mjs restore-candidate-registry-sources \
    --index "$CANDIDATE_ROOT/release-index.json" \
    --platform-root "$INSTALLED_ROOT"
  # Release-candidate bundles pack all candidate plugins into the local npm
  # fixture (RC_PACKAGES). Leave marketplace.sources intact in the base snapshot
  # so Registry-dependent journeys (e.g. S-431.5) keep their trusted Registry
  # source; write an explicit provenance marker so candidate npm-only shards
  # opt into dropping the canonical production Registry on their disposable clone.
  node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const [root] = process.argv.slice(1);
    const stateDir = path.join(root, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    const markerPath = path.join(stateDir, "journey-candidate-snapshot.json");
    fs.writeFileSync(
      markerPath,
      JSON.stringify({ schema: "kb.journey-candidate-snapshot/v1", npmCandidateOnly: true }, null, 2) + "\n",
      { mode: 0o600 },
    );
  ' "$INSTALLED_ROOT"
  if [[ -n "${CANDIDATE_REG_TAR:-}" ]]; then
    echo "Packaging compact candidate registry bundle into ${CANDIDATE_REG_TAR}"
    reg_stage="$SNAP_WORK/candidate-registry-stage"
    rm -rf "$reg_stage"
    mkdir -p "$reg_stage/e2e" "$reg_stage/.journey/release"
    cp -R "$RC_PACKAGES" "$reg_stage/e2e/packages"
    cp -R "$RC_CANDIDATE" "$reg_stage/.journey/release/journey-candidate"
    cat > "$reg_stage/candidate-install-config.json" <<'JSON'
{
  "marketplaceNpmUrl": "",
  "registryBindHost": "127.0.0.1",
  "registryBindPort": 0,
  "registryHostsAlias": "",
  "registryPublicOrigin": "",
  "nonNpmSourceKinds": []
}
JSON
    tar -C "$reg_stage" -cf "$CANDIDATE_REG_TAR" .
    rm -rf "$reg_stage"
    ls -lh "$CANDIDATE_REG_TAR"
  fi

  SNAPSHOT_SRC="$INSTALLED_ROOT"
  cleanup_rc_servers
  trap - EXIT
fi

"$BIN_DIR/kb-journey" snapshot create \
  --from "$SNAPSHOT_SRC" \
  --out "$SNAP_WORK/root" \
  --format cow \
  --sanitize-secrets \
  --json

"$BIN_DIR/kb-journey" snapshot inspect \
  --dir "$SNAP_WORK/root" \
  --json

tar -C "$SNAP_WORK" -cf "$SNAP_TAR" root root.manifest.json
ls -lh "$SNAP_TAR"
