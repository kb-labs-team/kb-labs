#!/bin/sh
set -eu

REPO="kb-labs-team/kb-labs"
BINARY="kb-create"
GITHUB_DOWNLOAD_BASE_URL="https://github.com/${REPO}/releases/download"
# Override only the release download origin (for local candidate testing).
# Unset, public installs continue to download from GitHub Releases.
DOWNLOAD_BASE_URL="${KB_CREATE_DOWNLOAD_BASE_URL:-$GITHUB_DOWNLOAD_BASE_URL}"
ACTIVE_DOWNLOAD_BASE_URL="$DOWNLOAD_BASE_URL"
DEST="${HOME}/.local/bin/${BINARY}"
INDEX_DEST="${XDG_DATA_HOME:-${HOME}/.local/share}/${BINARY}/release-index.json"
VERSION="latest"
CHANNEL="${KB_CREATE_CHANNEL:-stable}"
RESOLVED_VERSION=""
START_TS="$(date +%s)"

# BEGIN GENERATED COLOR POLICY
kb_color_enabled() {
  if [ -n "${NO_COLOR:-}" ]; then return 1; fi
  if [ "${FORCE_COLOR+x}" = x ] && { [ "$FORCE_COLOR" = false ] || [ "$FORCE_COLOR" = 0 ]; }; then return 1; fi
  if [ "${FORCE_COLOR+x}" = x ]; then
    case "$FORCE_COLOR" in
      ''|true) return 0 ;;
      false|0) ;;
      *)
        case "$FORCE_COLOR" in *[!0123456789]*) ;;
          *) case "$FORCE_COLOR" in *[123456789]*) return 0 ;; esac ;;
        esac
        ;;
    esac
  fi
  case "${TERM:-}" in [Dd][Uu][Mm][Bb]) return 1 ;; esac
  if [ -t 1 ]; then return 0; fi
  return 1
}
# END GENERATED COLOR POLICY
if kb_color_enabled; then
  C_RESET="$(printf '\033[0m')"
  C_BOLD="$(printf '\033[1m')"
  C_DIM="$(printf '\033[2m')"
  C_CYAN="$(printf '\033[36m')"
  C_GREEN="$(printf '\033[32m')"
  C_YELLOW="$(printf '\033[33m')"
  C_RED="$(printf '\033[31m')"
else
  C_RESET=""
  C_BOLD=""
  C_DIM=""
  C_CYAN=""
  C_GREEN=""
  C_YELLOW=""
  C_RED=""
fi

info() { printf "%s[INFO]%s %s\n" "$C_CYAN" "$C_RESET" "$1"; }
ok() { printf "%s[ OK ]%s %s\n" "$C_GREEN" "$C_RESET" "$1"; }
warn() { printf "%s[WARN]%s %s\n" "$C_YELLOW" "$C_RESET" "$1"; }
err() { printf "%s[ERR ]%s %s\n" "$C_RED" "$C_RESET" "$1" >&2; }
install_troubleshoot_hint() {
  printf "  Next: inspect the message above and check %s/install#troubleshooting\n" "${KB_DOCS_BASE_URL:-https://docs.kblabs.ru}" >&2
}

# The source is recorded as provenance; do not persist URL userinfo.
case "$DOWNLOAD_BASE_URL" in
  *://*)
    source_authority=${DOWNLOAD_BASE_URL#*://}
    source_authority=${source_authority%%/*}
    case "$source_authority" in *@*) err "The binary source URL must not contain credentials."; exit 1;; esac
    ;;
esac

# BEGIN GENERATED UNSUPPORTED PLATFORM
kb_unsupported_platform() {
  platform_os="$1"
  platform_arch="$2"
  err "$(printf 'KB_INSTALL_UNSUPPORTED_PLATFORM: %s/%s is not a supported platform.' "$platform_os" "$platform_arch")"
  err "$(printf '%s' 'Run the same command on a supported Linux or macOS system.')"
  exit 1
}
# END GENERATED UNSUPPORTED PLATFORM

usage() {
  cat <<'EOF'
Usage: install.sh [--version <tag>] [--channel <stable|canary>]

Options:
  --version <tag>       Install specific release tag (example: v1.2.3-binaries)
  --channel <name>      Channel to resolve "latest" from: stable or canary (default: KB_CREATE_CHANNEL or stable)
  -h, --help            Show this help
EOF
}

print_banner() {
  cat <<'EOF'
  _    _  ____    _          _           
 | | _| || __ )  | |    __ _| |__  ___   
 | |/ / ||  _ \  | |   / _` | '_ \/ __|  
 |   <| || |_) | | |__| (_| | |_) \__ \  
 |_|\_\_||____/  |_____\__,_|_.__/|___/  

EOF
  printf "%sKB Labs Launcher installer%s\n" "$C_BOLD" "$C_RESET"
  echo ""
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --version)
      shift
      if [ "$#" -eq 0 ]; then
        echo "Error: --version requires a value (example: v1.2.3)." >&2
        exit 1
      fi
      VERSION="$1"
      ;;
    --channel)
      shift
      if [ "$#" -eq 0 ]; then
        echo "Error: --channel requires a value (stable or canary)." >&2
        exit 1
      fi
      CHANNEL="$1"
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Error: unknown argument: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
  shift
done

if ! command -v curl >/dev/null 2>&1; then
  err "curl is required but not found in PATH."
  exit 1
fi

OS="$(uname -s | tr '[:upper:]' '[:lower:]')"
ARCH="$(uname -m)"

case "$ARCH" in
  x86_64) ARCH="amd64" ;;
  aarch64|arm64) ARCH="arm64" ;;
  *)
    err "Unsupported architecture: $ARCH"
    exit 1
    ;;
esac

case "$OS" in
  darwin|linux) ;;
  mingw*|msys*|cygwin*) kb_unsupported_platform windows "$ARCH" ;;
  *)
    err "Unsupported OS: $OS"
    exit 1
    ;;
esac

case "$CHANNEL" in
  stable|canary) ;;
  *)
    err "Unsupported channel: $CHANNEL (expected stable or canary)"
    exit 1
    ;;
esac

curl_download_with_fallback() {
  rel_path="$1"
  out_path="$2"
  primary_url="${ACTIVE_DOWNLOAD_BASE_URL}/${rel_path}"
  rm -f "$out_path"
  http_code="$(curl -sSL -w '%{http_code}' -o "$out_path" "$primary_url" 2>/dev/null)" || http_code=""
  case "$http_code" in
    2[0-9][0-9]|"")
      if [ -s "$out_path" ]; then
        return 0
      fi
      ;;
  esac
  if [ "$ACTIVE_DOWNLOAD_BASE_URL" != "$GITHUB_DOWNLOAD_BASE_URL" ] && [ "$http_code" = "404" ]; then
    fallback_url="${GITHUB_DOWNLOAD_BASE_URL}/${rel_path}"
    warn "Mirror returned HTTP 404 for ${rel_path}; falling back to GitHub Releases."
    if curl -fsSL "$fallback_url" -o "$out_path" && [ -s "$out_path" ]; then
      ACTIVE_DOWNLOAD_BASE_URL="$GITHUB_DOWNLOAD_BASE_URL"
      return 0
    fi
  fi
  return 1
}

if [ "$VERSION" = "latest" ]; then
  # `binaries-stable`/`binaries-canary` are tiny mutable GitHub Release assets
  # maintained by the workflow-engine release delivery path. Resolve it from
  # the same origin as the versioned assets, falling back to GitHub Releases
  # only when a non-GitHub mirror returns HTTP 404.
  TMP_CHANNEL="$(mktemp)"
  if ! curl_download_with_fallback "binaries-${CHANNEL}/channel.json" "$TMP_CHANNEL"; then
    rm -f "$TMP_CHANNEL"
    err "Unable to resolve the ${CHANNEL} binaries channel from the configured download base."
    exit 1
  fi
  CHANNEL_JSON="$(cat "$TMP_CHANNEL")"
  rm -f "$TMP_CHANNEL"
  RESOLVED_VERSION="$(printf '%s\n' "$CHANNEL_JSON" | sed -n 's/.*"tag":[[:space:]]*"\([^"]*-binaries\)".*/\1/p' | head -n 1)"
  if [ -z "$RESOLVED_VERSION" ]; then
    err "No binary release was found for ${REPO}."
    exit 1
  fi
else
  RESOLVED_VERSION="$VERSION"
fi

BINARY_FILE="${BINARY}-${OS}-${ARCH}"
BINARY_REL_PATH="${RESOLVED_VERSION}/${BINARY_FILE}"
CHECKSUMS_REL_PATH="${RESOLVED_VERSION}/checksums.txt"

print_banner
info "Repository: ${REPO}"
if [ "$VERSION" = "latest" ]; then
  if [ -n "$RESOLVED_VERSION" ]; then
    info "Channel: ${CHANNEL} (resolved to ${RESOLVED_VERSION})"
  else
    info "Channel: ${CHANNEL} (GitHub latest/download)"
  fi
else
  info "Channel: pinned (${RESOLVED_VERSION})"
fi
info "Target: ${OS}/${ARCH}  ->  ${BINARY_FILE}"
echo ""

TMP_BIN="$(mktemp)"
TMP_SUM="$(mktemp)"
TMP_INDEX="$(mktemp)"
TMP_SIG="$(mktemp)"
TMP_SOURCE="$(mktemp)"
cleanup() {
  rm -f "$TMP_BIN" "$TMP_SUM" "$TMP_INDEX" "$TMP_SIG" "$TMP_SOURCE"
}
trap cleanup EXIT

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    err "Neither sha256sum nor shasum found for checksum verification."
    install_troubleshoot_hint
    exit 1
  fi
}

info "Downloading ${BINARY_FILE}..."
curl_download_with_fallback "$BINARY_REL_PATH" "$TMP_BIN" || {
  install_troubleshoot_hint
  exit 1
}

info "Downloading checksums..."
curl_download_with_fallback "$CHECKSUMS_REL_PATH" "$TMP_SUM" || {
  install_troubleshoot_hint
  exit 1
}

EXPECTED="$(grep "  ${BINARY_FILE}$" "$TMP_SUM" | awk '{print $1}' | head -n 1)"
if [ -z "$EXPECTED" ]; then
  err "Checksum for ${BINARY_FILE} not found in checksums.txt."
  install_troubleshoot_hint
  exit 1
fi

ACTUAL="$(sha256_file "$TMP_BIN")"

if [ "$EXPECTED" != "$ACTUAL" ]; then
  err "Checksum mismatch for ${BINARY_FILE}."
  err "Expected: $EXPECTED"
  err "Actual:   $ACTUAL"
  install_troubleshoot_hint
  exit 1
fi

# Stage and verify release-index.json and optional detached signature BEFORE
# replacing $DEST or any cached launcher state. Never leave a working launcher
# replaced by one whose release index is missing, incomplete, or mismatched.
INDEX_REL_PATH="${RESOLVED_VERSION}/release-index.json"
info "Downloading release-index.json..."
if ! curl_download_with_fallback "$INDEX_REL_PATH" "$TMP_INDEX"; then
  err "Failed to download release-index.json for ${RESOLVED_VERSION}."
  install_troubleshoot_hint
  exit 1
fi

EXPECTED_INDEX="$(grep '  release-index.json$' "$TMP_SUM" | awk '{print $1}' | head -n 1)"
if [ -z "$EXPECTED_INDEX" ]; then
  err "Checksum for release-index.json not found in checksums.txt."
  install_troubleshoot_hint
  exit 1
fi

ACTUAL_INDEX="$(sha256_file "$TMP_INDEX")"
if [ "$EXPECTED_INDEX" != "$ACTUAL_INDEX" ]; then
  err "Checksum mismatch for release-index.json."
  err "Expected: $EXPECTED_INDEX"
  err "Actual:   $ACTUAL_INDEX"
  exit 1
fi

EXPECTED_SIG="$(grep '  release-index.json.sig$' "$TMP_SUM" | awk '{print $1}' | head -n 1)"
SIG_SAVED=0
if curl_download_with_fallback "${INDEX_REL_PATH}.sig" "$TMP_SIG"; then
  if [ ! -s "$TMP_SIG" ]; then
    err "Downloaded release-index.json.sig is empty."
    exit 1
  fi
  if [ -z "$EXPECTED_SIG" ]; then
    err "Checksum for release-index.json.sig not found in checksums.txt."
    exit 1
  fi
  ACTUAL_SIG="$(sha256_file "$TMP_SIG")"
  if [ "$EXPECTED_SIG" != "$ACTUAL_SIG" ]; then
    err "Checksum mismatch for release-index.json.sig."
    err "Expected: $EXPECTED_SIG"
    err "Actual:   $ACTUAL_SIG"
    exit 1
  fi
  SIG_SAVED=1
elif [ -n "${KB_CREATE_RELEASE_INDEX_PUBLIC_KEY:-}" ]; then
  err "Missing release-index.json.sig required by KB_CREATE_RELEASE_INDEX_PUBLIC_KEY"
  exit 1
elif [ -n "$EXPECTED_SIG" ]; then
  err "Missing release-index.json.sig listed in checksums.txt."
  install_troubleshoot_hint
  exit 1
else
  warn "release-index.json.sig not published; continuing with SHA-256 checksum verification only."
fi

chmod +x "$TMP_BIN"
chmod 600 "$TMP_SOURCE"
printf '%s\n' "$ACTIVE_DOWNLOAD_BASE_URL" > "$TMP_SOURCE"

# Commit staged artifacts only after every download and integrity check passes.
# Back up any existing target files in the same directories and restore all
# completed replacements if a later move fails.
INDEX_DIR="$(dirname "$INDEX_DEST")"
SOURCE_DEST="${INDEX_DIR}/binary-source"
SIG_DEST="${INDEX_DEST}.sig"
mkdir -p "$(dirname "$DEST")" "$INDEX_DIR"
STAGED_BIN="$(mktemp "$(dirname "$DEST")/.kb-create.tmp.XXXXXX")"
STAGED_INDEX="$(mktemp "${INDEX_DIR}/.release-index.tmp.XXXXXX")"
STAGED_SOURCE="$(mktemp "${INDEX_DIR}/.binary-source.tmp.XXXXXX")"
STAGED_SIG=""
if [ "$SIG_SAVED" -eq 1 ]; then
  STAGED_SIG="$(mktemp "${INDEX_DIR}/.release-index.sig.tmp.XXXXXX")"
fi

HAD_BIN=0; HAD_INDEX=0; HAD_SOURCE=0; HAD_SIG=0
BACKUP_BIN=""; BACKUP_INDEX=""; BACKUP_SOURCE=""; BACKUP_SIG=""
REPLACED_BIN=0; REPLACED_INDEX=0; REPLACED_SOURCE=0; REPLACED_SIG=0
COMMIT_DONE=0

cleanup() {
  rc=$?
  restore_failed=0
  keep_backup_bin=0; keep_backup_index=0; keep_backup_source=0; keep_backup_sig=0
  if [ "$COMMIT_DONE" -ne 1 ]; then
    if [ "$REPLACED_BIN" -eq 1 ]; then
      if [ "$HAD_BIN" -eq 1 ]; then
        if ! mv "$BACKUP_BIN" "$DEST"; then
          restore_failed=1; keep_backup_bin=1
          err "Rollback failed for $DEST; recovery backup preserved at $BACKUP_BIN"
        fi
      else
        rm -f "$DEST"
      fi
    fi
    if [ "$REPLACED_SOURCE" -eq 1 ]; then
      if [ "$HAD_SOURCE" -eq 1 ]; then
        if ! mv "$BACKUP_SOURCE" "$SOURCE_DEST"; then
          restore_failed=1; keep_backup_source=1
          err "Rollback failed for $SOURCE_DEST; recovery backup preserved at $BACKUP_SOURCE"
        fi
      else
        rm -f "$SOURCE_DEST"
      fi
    fi
    if [ "$REPLACED_INDEX" -eq 1 ]; then
      if [ "$HAD_INDEX" -eq 1 ]; then
        if ! mv "$BACKUP_INDEX" "$INDEX_DEST"; then
          restore_failed=1; keep_backup_index=1
          err "Rollback failed for $INDEX_DEST; recovery backup preserved at $BACKUP_INDEX"
        fi
      else
        rm -f "$INDEX_DEST"
      fi
    fi
    if [ "$REPLACED_SIG" -eq 1 ]; then
      if [ "$HAD_SIG" -eq 1 ]; then
        if ! mv "$BACKUP_SIG" "$SIG_DEST"; then
          restore_failed=1; keep_backup_sig=1
          err "Rollback failed for $SIG_DEST; recovery backup preserved at $BACKUP_SIG"
        fi
      else
        rm -f "$SIG_DEST"
      fi
    fi
  fi
  rm -f "$TMP_BIN" "$TMP_SUM" "$TMP_INDEX" "$TMP_SIG" "$TMP_SOURCE" \
    "$STAGED_BIN" "$STAGED_INDEX" "$STAGED_SOURCE" ${STAGED_SIG:+"$STAGED_SIG"}
  if [ "$keep_backup_bin" -eq 0 ] && [ -n "$BACKUP_BIN" ]; then rm -f "$BACKUP_BIN"; fi
  if [ "$keep_backup_index" -eq 0 ] && [ -n "$BACKUP_INDEX" ]; then rm -f "$BACKUP_INDEX"; fi
  if [ "$keep_backup_source" -eq 0 ] && [ -n "$BACKUP_SOURCE" ]; then rm -f "$BACKUP_SOURCE"; fi
  if [ "$keep_backup_sig" -eq 0 ] && [ -n "$BACKUP_SIG" ]; then rm -f "$BACKUP_SIG"; fi
  if [ "$restore_failed" -ne 0 ]; then
    exit 1
  fi
  exit "$rc"
}
trap cleanup EXIT

if [ -f "$DEST" ]; then
  BACKUP_BIN="$(mktemp "$(dirname "$DEST")/.kb-create.bak.XXXXXX")"
  cat "$DEST" > "$BACKUP_BIN"
  chmod +x "$BACKUP_BIN"
  HAD_BIN=1
fi
if [ -f "$INDEX_DEST" ]; then
  BACKUP_INDEX="$(mktemp "${INDEX_DIR}/.release-index.bak.XXXXXX")"
  cat "$INDEX_DEST" > "$BACKUP_INDEX"
  HAD_INDEX=1
fi
if [ -f "$SOURCE_DEST" ]; then
  BACKUP_SOURCE="$(mktemp "${INDEX_DIR}/.binary-source.bak.XXXXXX")"
  cat "$SOURCE_DEST" > "$BACKUP_SOURCE"
  chmod 600 "$BACKUP_SOURCE"
  HAD_SOURCE=1
fi
if [ -f "$SIG_DEST" ]; then
  BACKUP_SIG="$(mktemp "${INDEX_DIR}/.release-index.sig.bak.XXXXXX")"
  cat "$SIG_DEST" > "$BACKUP_SIG"
  HAD_SIG=1
fi

cat "$TMP_BIN" > "$STAGED_BIN"
chmod +x "$STAGED_BIN"
cat "$TMP_INDEX" > "$STAGED_INDEX"
cat "$TMP_SOURCE" > "$STAGED_SOURCE"
chmod 600 "$STAGED_SOURCE"
if [ "$SIG_SAVED" -eq 1 ]; then
  cat "$TMP_SIG" > "$STAGED_SIG"
  mv "$STAGED_SIG" "$SIG_DEST"
  REPLACED_SIG=1
else
  rm -f "$SIG_DEST"
  REPLACED_SIG=1
fi
mv "$STAGED_INDEX" "$INDEX_DEST"
REPLACED_INDEX=1
mv "$STAGED_SOURCE" "$SOURCE_DEST"
REPLACED_SOURCE=1
mv "$STAGED_BIN" "$DEST"
REPLACED_BIN=1
COMMIT_DONE=1

ensure_path() {
  # Already in current shell's PATH? Nothing to do.
  case ":$PATH:" in
    *":${HOME}/.local/bin:"*) return 0 ;;
  esac

  # Pick the user's shell profile. Prefer the one matching $SHELL.
  shell_name="$(basename "${SHELL:-}")"
  case "$shell_name" in
    zsh)  profile="${HOME}/.zshrc" ;;
    bash) profile="${HOME}/.bashrc" ;;
    *)
      # Fallback: prefer .zshrc if it exists (macOS default), else .bashrc.
      if [ -f "${HOME}/.zshrc" ]; then profile="${HOME}/.zshrc"
      else profile="${HOME}/.bashrc"; fi
      ;;
  esac

  export_line='export PATH="$HOME/.local/bin:$PATH"'
  marker='# Added by kb-create installer'

  # If already recorded in the profile, just remind the user to reload.
  if [ -f "$profile" ] && grep -Fq "$export_line" "$profile" 2>/dev/null; then
    echo ""
    warn "~/.local/bin is in $profile but not yet loaded in this shell."
    printf "  Run: %ssource %s%s\n" "$C_DIM" "$profile" "$C_RESET"
    printf "  Or open a new terminal window.\n"
    return 0
  fi

  # Append PATH export to the chosen profile.
  {
    echo ""
    echo "$marker"
    echo "$export_line"
  } >> "$profile"

  echo ""
  ok "Added ~/.local/bin to PATH via $profile"
  printf "  To use kb-create in this shell, run: %ssource %s%s\n" "$C_DIM" "$profile" "$C_RESET"
  printf "  Or open a new terminal window.\n"
}

ensure_path

END_TS="$(date +%s)"
ELAPSED="$((END_TS - START_TS))"

echo ""
ok "${BINARY} installed to $DEST"
ok "Checksum verified (${BINARY_FILE})"
if [ -n "$RESOLVED_VERSION" ]; then
  ok "Version: ${RESOLVED_VERSION}"
else
  ok "Version: latest"
fi
ok "Installation completed in ${ELAPSED}s"
if [ "$SIG_SAVED" -eq 1 ]; then
  ok "Release index checksum verified and signature saved to ${INDEX_DEST}.sig"
else
  ok "Release index checksum verified (no signature published) and saved to $INDEX_DEST"
fi
echo ""
if [ -z "${KB_INSTALL_NO_LAUNCH:-}" ] && [ -t 1 ] && [ -r /dev/tty ]; then
  printf "%sStart KB Labs setup now? [Y/n]%s " "$C_BOLD" "$C_RESET"
  if IFS= read -r _kb_launch_ans </dev/tty; then
    case "$_kb_launch_ans" in
      ''|y|Y|yes|YES|Yes)
        echo ""
        exec "$DEST" </dev/tty
        ;;
    esac
  fi
fi
printf "%sGet started:%s\n" "$C_BOLD" "$C_RESET"
printf "  %skb-create%s\n" "$C_DIM" "$C_RESET"
