#!/usr/bin/env bash
# Test suite for install.sh — the curl|sh entry point that installation-flow.md
# documents as Phase 1 ("A: curl install.sh" -> "B: SHA-256 checksum OK?" ->
# "C: kb-create binary in ~/.local/bin"), and that no existing test exercises:
# the published V2 e2e journey builds the Go binary in a temporary directory
# with `go build` and skips install.sh entirely.
#
# Runs fully offline by stubbing `curl` (a shim placed first on PATH) so no
# real network or GitHub release is involved. Linux + macOS only, matching
# the project's official support matrix (root CLAUDE.md).
#
# Usage:
#   bash tools/kb-create/install_test.sh
set -u

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
INSTALL_SH="$SCRIPT_DIR/install.sh"
# Resolved once, up front, against the real PATH — invoked by absolute path
# below so overriding PATH for install.sh's own tool lookups (curl, uname,
# etc.) doesn't also break finding the bash interpreter that runs it.
SYS_BASH="$(command -v bash)"

PASS=0
FAIL=0

pass() { PASS=$((PASS + 1)); printf '✅ %s\n' "$1"; }
fail() {
  FAIL=$((FAIL + 1))
  printf '❌ %s\n' "$1"
  printf '   %s\n' "$2"
}

# ── Fixture binary + checksum content shared by most cases ──────────────────

FAKE_BIN_CONTENT="fake-kb-create-binary-v1"
FAKE_SHA256="$(printf '%s' "$FAKE_BIN_CONTENT" | shasum -a 256 | awk '{print $1}')"

# Reproduce install.sh's own OS/ARCH normalization so BINARY_FILE matches
# exactly what the script under test computes — see install.sh's `case "$ARCH"`
# / `case "$OS"` blocks.
HOST_OS="$(uname -s | tr '[:upper:]' '[:lower:]')"
HOST_ARCH_RAW="$(uname -m)"
case "$HOST_ARCH_RAW" in
  x86_64) HOST_ARCH="amd64" ;;
  aarch64 | arm64) HOST_ARCH="arm64" ;;
  *) HOST_ARCH="$HOST_ARCH_RAW" ;;
esac
BINARY_FILE="kb-create-${HOST_OS}-${HOST_ARCH}"

# write_fake_curl installs a curl shim into $1 that answers install.sh's
# request shapes (stable/canary channel pointer, checksums.txt, the binary
# itself) using the env vars it reads at call time: FAKE_STABLE_TAG,
# FAKE_CANARY_TAG, FAKE_CANARY_MISSING, FAKE_CHECKSUM_LINE, FAKE_BIN_CONTENT.
# Single-quoted heredoc — no expansion at generation time, every value is
# resolved from the environment when the shim actually runs.
write_fake_curl() {
  local dir="$1"
  cat >"$dir/curl" <<'SHIM'
#!/bin/bash
set -e
url=""
outfile=""
args=("$@")
n=${#args[@]}
for ((i = 0; i < n; i++)); do
  case "${args[i]}" in
    -o) outfile="${args[$((i + 1))]}" ;;
    http*) url="${args[i]}" ;;
  esac
done
if [ -n "${FAKE_CURL_LOG:-}" ]; then
  printf '%s\n' "$url" >> "$FAKE_CURL_LOG"
fi
case "$url" in
  *binaries-stable/channel.json*)
    out='{ "schema": 1, "channel": "stable", "tag": "'"${FAKE_STABLE_TAG:-v9.9.9-binaries}"'" }'
    ;;
  *binaries-canary/channel.json*)
    if [ -n "${FAKE_CANARY_MISSING:-}" ]; then
      exit 22
    fi
    out='{ "schema": 1, "channel": "canary", "tag": "'"${FAKE_CANARY_TAG:-v9.9.9-binaries}"'" }'
    ;;
  *checksums.txt)
    out="$FAKE_CHECKSUM_LINE"
    ;;
  *release-index.json.sig)
    if [ -n "${FAKE_SIG_MISSING:-}" ]; then
      exit 22
    fi
    if [ "${FAKE_SIG_EMPTY:-}" = "1" ]; then
      out=""
    else
      out="${FAKE_SIG_CONTENT:-ZmFrZS1zaWduYXR1cmU=}"
    fi
    ;;
  *release-index.json)
    if [ -n "${FAKE_INDEX_MISSING:-}" ]; then
      exit 22
    fi
    out="${FAKE_INDEX_CONTENT:-$FAKE_BIN_CONTENT}"
    ;;
  *)
    out="$FAKE_BIN_CONTENT"
    ;;
esac
if [ -n "$outfile" ]; then
  printf '%s' "$out" >"$outfile"
else
  printf '%s' "$out"
fi
SHIM
  chmod +x "$dir/curl"
}

# curated_path builds a bin dir with symlinks to every external tool
# install.sh needs, EXCEPT the ones named in $@ — used to simulate "tool
# missing from PATH" (installation-flow.md's hard-fail branches around
# checksum verification).
curated_path() {
  local dir="$1"
  shift
  local exclude=" $* "
  for tool in uname tr grep awk sed head mktemp rm chmod mkdir mv date basename dirname cat sha256sum shasum; do
    case "$exclude" in
      *" $tool "*) continue ;;
    esac
    local real
    real="$(command -v "$tool" 2>/dev/null || true)"
    [ -n "$real" ] && ln -sf "$real" "$dir/$tool"
  done
}

# run_install runs install.sh with a fresh HOME + curated PATH (fake curl
# always included) and captures stdout+stderr and the exit code into globals
# RUN_OUT / RUN_CODE / RUN_HOME.
run_install() {
  RUN_HOME="$(mktemp -d)"
  local fakebin
  fakebin="$(mktemp -d)"
  write_fake_curl "$fakebin"
  local excl="${EXTRA_EXCLUDE:-}"
  curated_path "$fakebin" $excl
  RUN_OUT="$(HOME="$RUN_HOME" PATH="$fakebin" FAKE_STABLE_TAG="${FAKE_STABLE_TAG:-}" \
    FAKE_CANARY_TAG="${FAKE_CANARY_TAG:-}" FAKE_CANARY_MISSING="${FAKE_CANARY_MISSING:-}" \
    FAKE_INDEX_MISSING="${FAKE_INDEX_MISSING:-}" FAKE_INDEX_CONTENT="${FAKE_INDEX_CONTENT:-}" \
    FAKE_SIG_MISSING="${FAKE_SIG_MISSING:-}" FAKE_SIG_EMPTY="${FAKE_SIG_EMPTY:-}" FAKE_SIG_CONTENT="${FAKE_SIG_CONTENT:-}" \
    FAKE_CHECKSUM_LINE="${FAKE_CHECKSUM_LINE:-}" FAKE_BIN_CONTENT="$FAKE_BIN_CONTENT" \
    "$SYS_BASH" "$INSTALL_SH" "$@" 2>&1)"
  RUN_CODE=$?
}

# ── 1. Success path: checksum matches, binary lands in ~/.local/bin ─────────

FAKE_DEFAULT_SIG="ZmFrZS1zaWduYXR1cmU="
FAKE_DEFAULT_SIG_SHA256="$(printf '%s' "$FAKE_DEFAULT_SIG" | shasum -a 256 | awk '{print $1}')"
FULL_CHECKSUMS="$(printf '%s  %s\n%s  release-index.json\n%s  release-index.json.sig' "$FAKE_SHA256" "$BINARY_FILE" "$FAKE_SHA256" "$FAKE_DEFAULT_SIG_SHA256")"

test_success_path() {
  FAKE_CHECKSUM_LINE="$(printf '%s  %s\n%s  release-index.json' "$FAKE_SHA256" "$BINARY_FILE" "$FAKE_SHA256")"
  FAKE_SIG_MISSING=1
  run_install
  unset FAKE_SIG_MISSING
  if [ "$RUN_CODE" -ne 0 ]; then
    fail "success path" "expected exit 0, got $RUN_CODE. Output:\n$RUN_OUT"
    return
  fi
  local dest="$RUN_HOME/.local/bin/kb-create"
  if [ ! -f "$dest" ]; then
    fail "success path" "binary not found at $dest. Output:\n$RUN_OUT"
    return
  fi
  if [ ! -x "$dest" ]; then
    fail "success path" "binary at $dest is not executable"
    return
  fi
  if [ "$(cat "$dest")" != "$FAKE_BIN_CONTENT" ]; then
    fail "success path" "installed binary content does not match fixture"
    return
  fi
  case "$RUN_OUT" in
    *"Checksum verified"*) ;;
    *) fail "success path" "expected 'Checksum verified' in output:\n$RUN_OUT"; return ;;
  esac
  case "$RUN_OUT" in
    *"Version: v9.9.9-binaries"*) ;;
    *) fail "success path" "installer did not resolve the dedicated binary release tag:\n$RUN_OUT"; return ;;
  esac
  case "$RUN_OUT" in
    *"no signature published"*) ;;
    *) fail "success path" "expected honest unsigned message when .sig absent:\n$RUN_OUT"; return ;;
  esac
  case "$RUN_OUT" in
    *"signature saved to"*) fail "success path" "misleading 'signature saved' message when .sig absent:\n$RUN_OUT"; return ;;
  esac
  pass "success path: binary installed, executable, checksum verified"
}

# ── 2. Checksum mismatch aborts ─────────────────────────────────────────────

test_checksum_mismatch() {
  FAKE_CHECKSUM_LINE="0000000000000000000000000000000000000000000000000000000000000000  ${BINARY_FILE}"
  run_install
  if [ "$RUN_CODE" -eq 0 ]; then
    fail "checksum mismatch" "expected non-zero exit, got 0. Output:\n$RUN_OUT"
    return
  fi
  case "$RUN_OUT" in
    *"Checksum mismatch"*) ;;
    *) fail "checksum mismatch" "expected 'Checksum mismatch' in output:\n$RUN_OUT"; return ;;
  esac
  if [ -e "$RUN_HOME/.local/bin/kb-create" ]; then
    fail "checksum mismatch" "binary was installed despite mismatch"
    return
  fi
  pass "checksum mismatch: aborts, nothing installed"
}

# ── 3. checksums.txt missing an entry for this binary ───────────────────────

test_missing_checksum_entry() {
  FAKE_CHECKSUM_LINE="${FAKE_SHA256}  some-other-binary-linux-amd64"
  run_install
  if [ "$RUN_CODE" -eq 0 ]; then
    fail "missing checksum entry" "expected non-zero exit, got 0. Output:\n$RUN_OUT"
    return
  fi
  case "$RUN_OUT" in
    *"not found in checksums.txt"*) ;;
    *) fail "missing checksum entry" "expected 'not found in checksums.txt' in output:\n$RUN_OUT"; return ;;
  esac
  pass "missing checksum entry: aborts with a clear message"
}

# ── 4. Neither sha256sum nor shasum on PATH ─────────────────────────────────

test_no_checksum_tool() {
  FAKE_CHECKSUM_LINE="${FAKE_SHA256}  ${BINARY_FILE}"
  EXTRA_EXCLUDE="sha256sum shasum" run_install
  unset EXTRA_EXCLUDE
  if [ "$RUN_CODE" -eq 0 ]; then
    fail "no checksum tool" "expected non-zero exit, got 0. Output:\n$RUN_OUT"
    return
  fi
  case "$RUN_OUT" in
    *"Neither sha256sum nor shasum found"*) ;;
    *) fail "no checksum tool" "expected 'Neither sha256sum nor shasum found' in output:\n$RUN_OUT"; return ;;
  esac
  pass "no checksum tool: aborts with a clear message instead of a raw command-not-found error"
}

# ── 5. Re-running install.sh (idempotency) ──────────────────────────────────

test_idempotent_rerun() {
  FAKE_CHECKSUM_LINE="$FULL_CHECKSUMS"
  RUN_HOME="$(mktemp -d)"
  local fakebin
  fakebin="$(mktemp -d)"
  write_fake_curl "$fakebin"
  curated_path "$fakebin"

  local out1 code1 out2 code2
  out1="$(HOME="$RUN_HOME" PATH="$fakebin" FAKE_CHECKSUM_LINE="$FAKE_CHECKSUM_LINE" \
    FAKE_BIN_CONTENT="$FAKE_BIN_CONTENT" "$SYS_BASH" "$INSTALL_SH" 2>&1)"
  code1=$?
  out2="$(HOME="$RUN_HOME" PATH="$fakebin" FAKE_CHECKSUM_LINE="$FAKE_CHECKSUM_LINE" \
    FAKE_BIN_CONTENT="$FAKE_BIN_CONTENT" "$SYS_BASH" "$INSTALL_SH" 2>&1)"
  code2=$?

  if [ "$code1" -ne 0 ] || [ "$code2" -ne 0 ]; then
    fail "idempotent re-run" "expected both runs to exit 0, got $code1 / $code2.\nrun1:\n$out1\nrun2:\n$out2"
    return
  fi
  local dest="$RUN_HOME/.local/bin/kb-create"
  if [ "$(cat "$dest" 2>/dev/null)" != "$FAKE_BIN_CONTENT" ]; then
    fail "idempotent re-run" "binary missing or corrupted after second run"
    return
  fi
  # The PATH-export block must not be duplicated across the two runs.
  local zshrc="$RUN_HOME/.zshrc" bashrc="$RUN_HOME/.bashrc" marker_count=0
  for rc in "$zshrc" "$bashrc"; do
    [ -f "$rc" ] || continue
    marker_count=$((marker_count + $(grep -c '# Added by kb-create installer' "$rc" 2>/dev/null || echo 0)))
  done
  if [ "$marker_count" -gt 1 ]; then
    fail "idempotent re-run" "PATH export block duplicated across re-runs (found $marker_count markers)"
    return
  fi
  pass "idempotent re-run: second install.sh run succeeds, no duplicated PATH block"
}

# ── 6. --version pins a specific tag, skipping GitHub API resolution ────────

test_pinned_version() {
  FAKE_CHECKSUM_LINE="$FULL_CHECKSUMS"
  FAKE_STABLE_TAG="should-not-be-used"
  run_install --version v1.2.3
  unset FAKE_STABLE_TAG
  if [ "$RUN_CODE" -ne 0 ]; then
    fail "pinned version" "expected exit 0, got $RUN_CODE. Output:\n$RUN_OUT"
    return
  fi
  case "$RUN_OUT" in
    *"Channel: pinned (v1.2.3)"*) ;;
    *) fail "pinned version" "expected 'Channel: pinned (v1.2.3)' in output:\n$RUN_OUT"; return ;;
  esac
  pass "pinned version: --version v1.2.3 is used verbatim, no 'latest' resolution"
}

# ── Local candidate download base override ──────────────────────────────────

test_download_base_override() {
  FAKE_CHECKSUM_LINE="$FULL_CHECKSUMS"
  RUN_HOME="$(mktemp -d)"
  local fakebin log
  fakebin="$(mktemp -d)"
  log="$RUN_HOME/curl.log"
  write_fake_curl "$fakebin"
  curated_path "$fakebin"
  RUN_OUT="$(HOME="$RUN_HOME" PATH="$fakebin" FAKE_CURL_LOG="$log" \
    FAKE_CHECKSUM_LINE="$FAKE_CHECKSUM_LINE" FAKE_BIN_CONTENT="$FAKE_BIN_CONTENT" \
    KB_CREATE_DOWNLOAD_BASE_URL="http://candidate.test/releases" \
    "$SYS_BASH" "$INSTALL_SH" --version journey-candidate 2>&1)"
  RUN_CODE=$?
  if [ "$RUN_CODE" -ne 0 ]; then
    fail "download base override" "expected exit 0, got $RUN_CODE. Output:\n$RUN_OUT"
    return
  fi
  if ! grep -Fq "http://candidate.test/releases/journey-candidate/$BINARY_FILE" "$log" || \
     ! grep -Fq "http://candidate.test/releases/journey-candidate/checksums.txt" "$log" || \
     ! grep -Fq "http://candidate.test/releases/journey-candidate/release-index.json" "$log"; then
    fail "download base override" "installer did not fetch candidate assets from the override. URLs:\n$(cat "$log" 2>/dev/null)"
    return
  fi
  if [ ! -f "$RUN_HOME/.local/share/kb-create/binary-source" ] || [ "$(cat "$RUN_HOME/.local/share/kb-create/binary-source")" != "http://candidate.test/releases" ]; then
    fail "download base override" "verified index did not retain its download source"
    return
  fi
  if [ -e "$RUN_HOME/.local/share/kb-create/bin-dir" ]; then
    fail "download base override" "installer wrote an unused destination record"
    return
  fi
  pass "download base override: pinned binary, checksums and release index use the local origin"
}

# ── 7. --channel defaults to stable ──────────────────────────────────────

test_channel_defaults_to_stable() {
  FAKE_CHECKSUM_LINE="$FULL_CHECKSUMS"
  FAKE_STABLE_TAG="v1.0.0-binaries"
  FAKE_CANARY_TAG="should-not-be-used"
  run_install
  unset FAKE_STABLE_TAG FAKE_CANARY_TAG
  if [ "$RUN_CODE" -ne 0 ]; then
    fail "channel defaults to stable" "expected exit 0, got $RUN_CODE. Output:\n$RUN_OUT"
    return
  fi
  case "$RUN_OUT" in
    *"Channel: stable (resolved to v1.0.0-binaries)"*) ;;
    *) fail "channel defaults to stable" "expected stable channel resolution in output:\n$RUN_OUT"; return ;;
  esac
  pass "channel defaults to stable: no --channel flag resolves via binaries-stable"
}

# ── 8. --channel canary resolves via the canary pointer ─────────────────────

test_channel_canary() {
  FAKE_CHECKSUM_LINE="$FULL_CHECKSUMS"
  FAKE_STABLE_TAG="should-not-be-used"
  FAKE_CANARY_TAG="v1.1.0-binaries"
  run_install --channel canary
  unset FAKE_STABLE_TAG FAKE_CANARY_TAG
  if [ "$RUN_CODE" -ne 0 ]; then
    fail "channel canary" "expected exit 0, got $RUN_CODE. Output:\n$RUN_OUT"
    return
  fi
  case "$RUN_OUT" in
    *"Channel: canary (resolved to v1.1.0-binaries)"*) ;;
    *) fail "channel canary" "expected canary channel resolution in output:\n$RUN_OUT"; return ;;
  esac
  pass "channel canary: --channel canary resolves via binaries-canary, not binaries-stable"
}

test_channel_env_and_flag_override() {
  FAKE_CHECKSUM_LINE="$FULL_CHECKSUMS"
  FAKE_STABLE_TAG="v1.0.0-binaries"
  FAKE_CANARY_TAG="v1.1.0-binaries"
  KB_CREATE_CHANNEL=canary run_install
  if [ "$RUN_CODE" -ne 0 ]; then
    unset FAKE_STABLE_TAG FAKE_CANARY_TAG
    fail "channel env canary" "expected exit 0, got $RUN_CODE. Output:\n$RUN_OUT"
    return
  fi
  case "$RUN_OUT" in
    *"Channel: canary (resolved to v1.1.0-binaries)"*) ;;
    *) unset FAKE_STABLE_TAG FAKE_CANARY_TAG; fail "channel env canary" "expected canary resolution from KB_CREATE_CHANNEL:\n$RUN_OUT"; return ;;
  esac

  KB_CREATE_CHANNEL=canary run_install --channel stable
  unset FAKE_STABLE_TAG FAKE_CANARY_TAG
  if [ "$RUN_CODE" -ne 0 ]; then
    fail "channel flag override" "expected exit 0, got $RUN_CODE. Output:\n$RUN_OUT"
    return
  fi
  case "$RUN_OUT" in
    *"Channel: stable (resolved to v1.0.0-binaries)"*) ;;
    *) fail "channel flag override" "expected --channel stable to override KB_CREATE_CHANNEL=canary:\n$RUN_OUT"; return ;;
  esac
  pass "channel env: KB_CREATE_CHANNEL=canary selects canary and --channel overrides it"
}

# ── 9. --version pin skips channel resolution entirely, even with --channel ─

test_pinned_version_ignores_channel() {
  FAKE_CHECKSUM_LINE="$FULL_CHECKSUMS"
  FAKE_STABLE_TAG="should-not-be-used"
  FAKE_CANARY_TAG="should-not-be-used"
  run_install --version v1.2.3 --channel canary
  unset FAKE_STABLE_TAG FAKE_CANARY_TAG
  if [ "$RUN_CODE" -ne 0 ]; then
    fail "pinned version ignores channel" "expected exit 0, got $RUN_CODE. Output:\n$RUN_OUT"
    return
  fi
  case "$RUN_OUT" in
    *"Channel: pinned (v1.2.3)"*) ;;
    *) fail "pinned version ignores channel" "expected 'Channel: pinned (v1.2.3)' in output:\n$RUN_OUT"; return ;;
  esac
  pass "pinned version ignores channel: --version wins over --channel, no pointer lookup"
}

# ── 10. Unsupported --channel value is rejected before any network call ─────

test_invalid_channel() {
  FAKE_CHECKSUM_LINE="${FAKE_SHA256}  ${BINARY_FILE}"
  run_install --channel bogus
  if [ "$RUN_CODE" -eq 0 ]; then
    fail "invalid channel" "expected non-zero exit, got 0. Output:\n$RUN_OUT"
    return
  fi
  case "$RUN_OUT" in
    *"Unsupported channel: bogus"*) ;;
    *) fail "invalid channel" "expected 'Unsupported channel: bogus' in output:\n$RUN_OUT"; return ;;
  esac
  pass "invalid channel: rejected with a clear error before resolving 'latest'"
}

# ── 11. --channel requires a value ───────────────────────────────────────────

test_channel_missing_value() {
  run_install --channel
  if [ "$RUN_CODE" -eq 0 ]; then
    fail "--channel missing value" "expected non-zero exit, got 0. Output:\n$RUN_OUT"
    return
  fi
  case "$RUN_OUT" in
    *"--channel requires a value"*) ;;
    *) fail "--channel missing value" "expected '--channel requires a value' in output:\n$RUN_OUT"; return ;;
  esac
  pass "--channel missing value: rejected with a clear error"
}

# ── 12. Canary pointer release absent -> clear resolution failure ───────────

test_canary_pointer_missing() {
  FAKE_CHECKSUM_LINE="${FAKE_SHA256}  ${BINARY_FILE}"
  FAKE_CANARY_MISSING=1
  run_install --channel canary
  unset FAKE_CANARY_MISSING
  if [ "$RUN_CODE" -eq 0 ]; then
    fail "canary pointer missing" "expected non-zero exit, got 0. Output:\n$RUN_OUT"
    return
  fi
  case "$RUN_OUT" in
    *"Unable to resolve the canary binaries channel"*) ;;
    *) fail "canary pointer missing" "expected canary resolution error in output:\n$RUN_OUT"; return ;;
  esac
  pass "canary pointer missing: aborts with a clear message instead of a raw curl error"
}

# ── 13. -h/--help and unknown-argument handling ─────────────────────────────

test_help_flag() {
  run_install --help
  if [ "$RUN_CODE" -ne 0 ]; then
    fail "--help" "expected exit 0, got $RUN_CODE"
    return
  fi
  case "$RUN_OUT" in
    *"Usage: install.sh"*) ;;
    *) fail "--help" "expected usage text in output:\n$RUN_OUT"; return ;;
  esac
  pass "--help: prints usage, exits 0"
}

test_unknown_argument() {
  run_install --bogus-flag
  if [ "$RUN_CODE" -eq 0 ]; then
    fail "unknown argument" "expected non-zero exit, got 0"
    return
  fi
  case "$RUN_OUT" in
    *"unknown argument"*) ;;
    *) fail "unknown argument" "expected 'unknown argument' in output:\n$RUN_OUT"; return ;;
  esac
  pass "unknown argument: rejected with a clear error"
}

test_download_source_rejects_credentials() {
  local tmp_home fakebin output exit_code
  tmp_home="$(mktemp -d)"; fakebin="$(mktemp -d)"
  write_fake_curl "$fakebin"; curated_path "$fakebin"
  output="$(HOME="$tmp_home" PATH="$fakebin" FAKE_BIN_CONTENT="$FAKE_BIN_CONTENT" FAKE_CHECKSUM_LINE="${FAKE_SHA256}  ${BINARY_FILE}" KB_CREATE_DOWNLOAD_BASE_URL="http://user:secret-password@candidate.test" "$SYS_BASH" "$INSTALL_SH" --version journey-candidate 2>&1)"; exit_code=$?
  if [ "$exit_code" -eq 0 ] || [ -e "$tmp_home/.local/share/kb-create/binary-source" ]; then fail "credential source" "installer accepted and recorded URL credentials"; return; fi
  case "$output" in *secret-password*) fail "credential source" "installer disclosed URL credentials"; return;; esac
  pass "credential source: credentials refused without disclosure"
}

test_xdg_saved_index() {
  local data
  data="$(mktemp -d)"
  FAKE_CHECKSUM_LINE="$FULL_CHECKSUMS"
  XDG_DATA_HOME="$data" run_install --version v1.2.3
  if [ "$RUN_CODE" -ne 0 ] || [ ! -f "$data/kb-create/release-index.json" ] || [ ! -f "$data/kb-create/binary-source" ]; then
    fail "XDG launcher data" "index and source not saved under XDG_DATA_HOME: $RUN_OUT"
    return
  fi
  pass "XDG launcher data: saved index and source share the requested directory"
}

test_channel_from_configured_base() {
  local log
  log="$(mktemp)"
  export FAKE_CURL_LOG="$log" KB_CREATE_DOWNLOAD_BASE_URL="http://fixture.test/releases"
  FAKE_CHECKSUM_LINE="$FULL_CHECKSUMS"
  run_install --channel canary
  unset FAKE_CURL_LOG KB_CREATE_DOWNLOAD_BASE_URL
  if [ "$RUN_CODE" -ne 0 ] || ! grep -Fx 'http://fixture.test/releases/binaries-canary/channel.json' "$log" >/dev/null; then
    fail "configured channel base" "pointer was not resolved from the configured base: $(cat "$log")"
    return
  fi
  pass "configured channel base: pointer and assets use the same origin"
}

# case: S-285.21
test_mirror_404_falls_back_to_github() {
  RUN_HOME="$(mktemp -d)"
  local fakebin log
  fakebin="$(mktemp -d)"
  log="$RUN_HOME/curl.log"
  cat >"$fakebin/curl" <<'SHIM'
#!/bin/bash
set -e
url=""
outfile=""
writefmt=""
args=("$@")
n=${#args[@]}
for ((i = 0; i < n; i++)); do
  case "${args[i]}" in
    -o) outfile="${args[$((i + 1))]}" ;;
    -w) writefmt="${args[$((i + 1))]}" ;;
    http*) url="${args[i]}" ;;
  esac
done
printf '%s\n' "$url" >> "$FAKE_CURL_LOG"
case "$url" in
  https://releases.kblabs.ru/*)
    if [ -n "$outfile" ]; then printf 'not found' >"$outfile"; fi
    if [ "$writefmt" = '%{http_code}' ]; then printf '404'; fi
    exit 0
    ;;
  https://github.com/kb-labs-team/kb-labs/releases/download/*/checksums.txt)
    out="$FAKE_CHECKSUM_LINE"
    ;;
  https://github.com/kb-labs-team/kb-labs/releases/download/*/release-index.json.sig)
    out="$FAKE_DEFAULT_SIG"
    ;;
  https://github.com/kb-labs-team/kb-labs/releases/download/*/release-index.json)
    out="$FAKE_BIN_CONTENT"
    ;;
  https://github.com/kb-labs-team/kb-labs/releases/download/*)
    out="$FAKE_BIN_CONTENT"
    ;;
  *)
    exit 22
    ;;
esac
if [ -n "$outfile" ]; then printf '%s' "$out" >"$outfile"; else printf '%s' "$out"; fi
if [ "$writefmt" = '%{http_code}' ]; then printf '200'; fi
SHIM
  chmod +x "$fakebin/curl"
  curated_path "$fakebin"
  local checksums
  checksums="$FULL_CHECKSUMS"
  RUN_OUT="$(HOME="$RUN_HOME" PATH="$fakebin" FAKE_CURL_LOG="$log" \
    FAKE_CHECKSUM_LINE="$checksums" FAKE_BIN_CONTENT="$FAKE_BIN_CONTENT" \
    FAKE_DEFAULT_SIG="$FAKE_DEFAULT_SIG" \
    KB_CREATE_DOWNLOAD_BASE_URL="https://releases.kblabs.ru" \
    "$SYS_BASH" "$INSTALL_SH" --version v2.122.0-binaries 2>&1)"
  RUN_CODE=$?
  if [ "$RUN_CODE" -ne 0 ]; then
    fail "mirror 404 fallback" "expected exit 0, got $RUN_CODE. Output:\n$RUN_OUT"
    return
  fi
  if ! grep -Fq "https://releases.kblabs.ru/v2.122.0-binaries/$BINARY_FILE" "$log" || \
     ! grep -Fq "https://github.com/kb-labs-team/kb-labs/releases/download/v2.122.0-binaries/$BINARY_FILE" "$log"; then
    fail "mirror 404 fallback" "did not try mirror then GitHub Releases. URLs:\n$(cat "$log")"
    return
  fi
  if [ "$(cat "$RUN_HOME/.local/share/kb-create/binary-source" 2>/dev/null)" != "https://github.com/kb-labs-team/kb-labs/releases/download" ]; then
    fail "mirror 404 fallback" "binary-source did not record working fallback base"
    return
  fi
  pass "mirror 404 fallback: falls back to GitHub Releases and verifies checksum"
}

# case: S-285.21
test_mirror_500_does_not_fall_back() {
  RUN_HOME="$(mktemp -d)"
  local fakebin log
  fakebin="$(mktemp -d)"
  log="$RUN_HOME/curl.log"
  cat >"$fakebin/curl" <<'SHIM'
#!/bin/bash
set -e
url=""
outfile=""
writefmt=""
args=("$@")
n=${#args[@]}
for ((i = 0; i < n; i++)); do
  case "${args[i]}" in
    -o) outfile="${args[$((i + 1))]}" ;;
    -w) writefmt="${args[$((i + 1))]}" ;;
    http*) url="${args[i]}" ;;
  esac
done
printf '%s\n' "$url" >> "$FAKE_CURL_LOG"
if [ -n "$outfile" ]; then printf 'server error' >"$outfile"; fi
if [ "$writefmt" = '%{http_code}' ]; then printf '500'; fi
exit 0
SHIM
  chmod +x "$fakebin/curl"
  curated_path "$fakebin"
  RUN_OUT="$(HOME="$RUN_HOME" PATH="$fakebin" FAKE_CURL_LOG="$log" \
    KB_CREATE_DOWNLOAD_BASE_URL="https://releases.kblabs.ru" \
    "$SYS_BASH" "$INSTALL_SH" --version v2.122.0-binaries 2>&1)"
  RUN_CODE=$?
  if [ "$RUN_CODE" -eq 0 ]; then
    fail "mirror 500 no fallback" "expected non-zero exit on HTTP 500"
    return
  fi
  if grep -Fq "github.com" "$log"; then
    fail "mirror 500 no fallback" "unexpected fallback to GitHub on HTTP 500. URLs:\n$(cat "$log")"
    return
  fi
  pass "mirror 500 no fallback: fails closed without falling back"
}

test_recommends_bare_kb_create_and_no_launch() {
  FAKE_CHECKSUM_LINE="$FULL_CHECKSUMS"
  FAKE_STABLE_TAG="v2.122.0-binaries"
  RUN_HOME="$(mktemp -d)"
  local fakebin
  fakebin="$(mktemp -d)"
  write_fake_curl "$fakebin"
  curated_path "$fakebin"
  RUN_OUT="$(HOME="$RUN_HOME" PATH="$fakebin" FAKE_STABLE_TAG="$FAKE_STABLE_TAG" \
    FAKE_CHECKSUM_LINE="$FAKE_CHECKSUM_LINE" FAKE_BIN_CONTENT="$FAKE_BIN_CONTENT" \
    KB_INSTALL_NO_LAUNCH=1 "$SYS_BASH" "$INSTALL_SH" 2>&1)"
  RUN_CODE=$?
  if [ "$RUN_CODE" -ne 0 ]; then
    fail "bare kb-create CTA" "expected exit 0, got $RUN_CODE. Output:\n$RUN_OUT"
    return
  fi
  case "$RUN_OUT" in
    *"Get started:"*"  kb-create"*) ;;
    *) fail "bare kb-create CTA" "expected bare kb-create CTA in output:\n$RUN_OUT"; return ;;
  esac
  case "$RUN_OUT" in
    *"  kb-create install"*) fail "bare kb-create CTA" "legacy 'kb-create install' CTA remained:\n$RUN_OUT"; return ;;
  esac
  pass "bare kb-create CTA: recommends bare kb-create and honors KB_INSTALL_NO_LAUNCH=1"
}

# ── Atomic staging & signature regression tests (P1-10) ─────────────────────

seed_existing_install() {
  local home="$1"
  mkdir -p "$home/.local/bin" "$home/.local/share/kb-create"
  printf 'previous-working-launcher' > "$home/.local/bin/kb-create"
  chmod +x "$home/.local/bin/kb-create"
  printf 'previous-index' > "$home/.local/share/kb-create/release-index.json"
  printf 'previous-sig' > "$home/.local/share/kb-create/release-index.json.sig"
}

assert_existing_install_preserved() {
  local label="$1" home="$2"
  if [ "$(cat "$home/.local/bin/kb-create" 2>/dev/null)" != "previous-working-launcher" ]; then
    fail "$label" "existing binary was overwritten on failed install"
    return 1
  fi
  if [ "$(cat "$home/.local/share/kb-create/release-index.json" 2>/dev/null)" != "previous-index" ]; then
    fail "$label" "existing release-index.json was overwritten on failed install"
    return 1
  fi
  if [ "$(cat "$home/.local/share/kb-create/release-index.json.sig" 2>/dev/null)" != "previous-sig" ]; then
    fail "$label" "existing release-index.json.sig was overwritten on failed install"
    return 1
  fi
  return 0
}

run_install_over_existing() {
  RUN_HOME="$(mktemp -d)"
  seed_existing_install "$RUN_HOME"
  local fakebin
  fakebin="$(mktemp -d)"
  write_fake_curl "$fakebin"
  curated_path "$fakebin"
  RUN_OUT="$(HOME="$RUN_HOME" PATH="$fakebin" FAKE_STABLE_TAG="${FAKE_STABLE_TAG:-}" \
    FAKE_INDEX_MISSING="${FAKE_INDEX_MISSING:-}" FAKE_INDEX_CONTENT="${FAKE_INDEX_CONTENT:-}" \
    FAKE_SIG_MISSING="${FAKE_SIG_MISSING:-}" FAKE_SIG_EMPTY="${FAKE_SIG_EMPTY:-}" FAKE_SIG_CONTENT="${FAKE_SIG_CONTENT:-}" \
    FAKE_CHECKSUM_LINE="${FAKE_CHECKSUM_LINE:-}" FAKE_BIN_CONTENT="$FAKE_BIN_CONTENT" \
    "$SYS_BASH" "$INSTALL_SH" "$@" 2>&1)"
  RUN_CODE=$?
}

test_atomic_missing_index_checksum() {
  FAKE_CHECKSUM_LINE="${FAKE_SHA256}  ${BINARY_FILE}"
  run_install_over_existing --version v2.0.0-binaries
  if [ "$RUN_CODE" -eq 0 ]; then
    fail "missing index checksum" "expected non-zero exit when release-index.json missing from checksums.txt"
    return
  fi
  assert_existing_install_preserved "missing index checksum" "$RUN_HOME" || return
  pass "atomic staging: missing release-index.json checksum preserves existing install"
}

test_atomic_missing_index_download() {
  FAKE_CHECKSUM_LINE="$FULL_CHECKSUMS"
  FAKE_INDEX_MISSING=1
  run_install_over_existing --version v2.0.0-binaries
  unset FAKE_INDEX_MISSING
  if [ "$RUN_CODE" -eq 0 ]; then
    fail "missing index download" "expected non-zero exit when release-index.json download fails"
    return
  fi
  assert_existing_install_preserved "missing index download" "$RUN_HOME" || return
  pass "atomic staging: failed release-index.json download preserves existing install"
}

test_atomic_index_checksum_mismatch() {
  FAKE_CHECKSUM_LINE="$(printf '%s  %s\n0000000000000000000000000000000000000000000000000000000000000000  release-index.json' "$FAKE_SHA256" "$BINARY_FILE")"
  run_install_over_existing --version v2.0.0-binaries
  if [ "$RUN_CODE" -eq 0 ]; then
    fail "index checksum mismatch" "expected non-zero exit on release-index.json mismatch"
    return
  fi
  assert_existing_install_preserved "index checksum mismatch" "$RUN_HOME" || return
  pass "atomic staging: release-index.json mismatch preserves existing install"
}

test_atomic_missing_required_sig() {
  FAKE_CHECKSUM_LINE="$(printf '%s  %s\n%s  release-index.json' "$FAKE_SHA256" "$BINARY_FILE" "$FAKE_SHA256")"
  FAKE_SIG_MISSING=1
  KB_CREATE_RELEASE_INDEX_PUBLIC_KEY="AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" \
    run_install_over_existing --version v2.0.0-binaries
  unset FAKE_SIG_MISSING
  if [ "$RUN_CODE" -eq 0 ]; then
    fail "missing required sig" "expected non-zero exit when .sig missing and public key set"
    return
  fi
  assert_existing_install_preserved "missing required sig" "$RUN_HOME" || return
  pass "atomic staging: missing required .sig preserves existing install"
}

test_atomic_sig_checksum_mismatch() {
  FAKE_CHECKSUM_LINE="$(printf '%s  %s\n%s  release-index.json\n0000000000000000000000000000000000000000000000000000000000000000  release-index.json.sig' "$FAKE_SHA256" "$BINARY_FILE" "$FAKE_SHA256")"
  run_install_over_existing --version v2.0.0-binaries
  if [ "$RUN_CODE" -eq 0 ]; then
    fail "sig checksum mismatch" "expected non-zero exit on release-index.json.sig mismatch"
    return
  fi
  assert_existing_install_preserved "sig checksum mismatch" "$RUN_HOME" || return
  pass "atomic staging: .sig checksum mismatch preserves existing install"
}

test_signed_index_saved_and_verified() {
  local sig="ZmFrZS1zaWduYXR1cmU="
  local sig_sha
  sig_sha="$(printf '%s' "$sig" | shasum -a 256 | awk '{print $1}')"
  FAKE_CHECKSUM_LINE="$(printf '%s  %s\n%s  release-index.json\n%s  release-index.json.sig' "$FAKE_SHA256" "$BINARY_FILE" "$FAKE_SHA256" "$sig_sha")"
  FAKE_SIG_CONTENT="$sig"
  run_install --version v2.0.0-binaries
  unset FAKE_SIG_CONTENT
  if [ "$RUN_CODE" -ne 0 ]; then
    fail "signed index saved" "expected exit 0, got $RUN_CODE. Output:\n$RUN_OUT"
    return
  fi
  if [ "$(cat "$RUN_HOME/.local/share/kb-create/release-index.json.sig" 2>/dev/null)" != "$sig" ]; then
    fail "signed index saved" "release-index.json.sig was not saved"
    return
  fi
  case "$RUN_OUT" in
    *"signature saved to"*"release-index.json.sig"*) ;;
    *) fail "signed index saved" "expected honest signature saved message:\n$RUN_OUT"; return ;;
  esac
  pass "atomic staging: signed index checksum verified and .sig saved"
}

test_atomic_empty_sig_rejected() {
  FAKE_CHECKSUM_LINE="$FULL_CHECKSUMS"
  FAKE_SIG_EMPTY=1
  run_install_over_existing --version v2.0.0-binaries
  unset FAKE_SIG_EMPTY
  if [ "$RUN_CODE" -eq 0 ]; then
    fail "empty sig rejected" "expected non-zero exit when downloaded .sig is empty"
    return
  fi
  assert_existing_install_preserved "empty sig rejected" "$RUN_HOME" || return
  pass "atomic staging: empty .sig rejected and preserves existing install"
}

test_atomic_unchecksummed_sig_rejected() {
  FAKE_CHECKSUM_LINE="$(printf '%s  %s\n%s  release-index.json' "$FAKE_SHA256" "$BINARY_FILE" "$FAKE_SHA256")"
  run_install_over_existing --version v2.0.0-binaries
  if [ "$RUN_CODE" -eq 0 ]; then
    fail "unchecksummed sig rejected" "expected non-zero exit when downloaded .sig has no checksum entry"
    return
  fi
  assert_existing_install_preserved "unchecksummed sig rejected" "$RUN_HOME" || return
  pass "atomic staging: unchecksummed .sig rejected and preserves existing install"
}

test_atomic_mid_commit_rollback() {
  FAKE_CHECKSUM_LINE="$FULL_CHECKSUMS"
  RUN_HOME="$(mktemp -d)"
  seed_existing_install "$RUN_HOME"
  local fakebin real_mv
  fakebin="$(mktemp -d)"
  write_fake_curl "$fakebin"
  curated_path "$fakebin"
  real_mv="$(command -v mv)"
  rm -f "$fakebin/mv"
  cat >"$fakebin/mv" <<SHIM
#!/bin/bash
if [[ "\$2" == *"/release-index.json" && "\$1" == *".release-index.tmp."* ]]; then
  echo "simulated disk error moving release-index.json" >&2
  exit 1
fi
exec "$real_mv" "\$@"
SHIM
  chmod +x "$fakebin/mv"
  RUN_OUT="$(HOME="$RUN_HOME" PATH="$fakebin" FAKE_CHECKSUM_LINE="$FAKE_CHECKSUM_LINE" \
    FAKE_BIN_CONTENT="$FAKE_BIN_CONTENT" "$SYS_BASH" "$INSTALL_SH" --version v2.0.0-binaries 2>&1)"
  RUN_CODE=$?
  if [ "$RUN_CODE" -eq 0 ]; then
    fail "mid-commit rollback" "expected non-zero exit on simulated mv failure"
    return
  fi
  assert_existing_install_preserved "mid-commit rollback" "$RUN_HOME" || return
  pass "atomic staging: mid-commit failure rolls back .sig and preserves existing install"
}

test_atomic_rollback_failure_preserves_backups() {
  FAKE_CHECKSUM_LINE="$FULL_CHECKSUMS"
  RUN_HOME="$(mktemp -d)"
  seed_existing_install "$RUN_HOME"
  local fakebin real_mv
  fakebin="$(mktemp -d)"
  write_fake_curl "$fakebin"
  curated_path "$fakebin"
  real_mv="$(command -v mv)"
  rm -f "$fakebin/mv"
  cat >"$fakebin/mv" <<SHIM
#!/bin/bash
if [[ "\$2" == *"/release-index.json" && "\$1" == *".release-index.tmp."* ]]; then
  echo "simulated disk error moving release-index.json" >&2
  exit 1
fi
if [[ "\$2" == *"/release-index.json.sig" && "\$1" == *".release-index.sig.bak."* ]]; then
  echo "simulated disk error restoring release-index.json.sig" >&2
  exit 1
fi
exec "$real_mv" "\$@"
SHIM
  chmod +x "$fakebin/mv"
  RUN_OUT="$(HOME="$RUN_HOME" PATH="$fakebin" FAKE_CHECKSUM_LINE="$FAKE_CHECKSUM_LINE" \
    FAKE_BIN_CONTENT="$FAKE_BIN_CONTENT" "$SYS_BASH" "$INSTALL_SH" --version v2.0.0-binaries 2>&1)"
  RUN_CODE=$?
  if [ "$RUN_CODE" -eq 0 ]; then
    fail "rollback failure preserves backup" "expected non-zero exit when rollback mv fails"
    return
  fi
  case "$RUN_OUT" in
    *"Rollback failed for"*"release-index.json.sig"*"recovery backup preserved at"*".release-index.sig.bak."*) ;;
    *) fail "rollback failure preserves backup" "expected recovery backup path in output:\n$RUN_OUT"; return ;;
  esac
  local bak_file
  bak_file="$(printf '%s\n' "$RUN_HOME/.local/share/kb-create"/.release-index.sig.bak.*)"
  if [ ! -f "$bak_file" ] || [ "$(cat "$bak_file")" != "previous-sig" ]; then
    fail "rollback failure preserves backup" "recovery backup was deleted or corrupted: $bak_file"
    return
  fi
  pass "atomic staging: failed rollback keeps recovery backup and reports its path"
}

# ── run everything ───────────────────────────────────────────────────────────

if [ ! -f "$INSTALL_SH" ]; then
  echo "install.sh not found at $INSTALL_SH" >&2
  exit 1
fi

case "$(uname -s)" in
  Darwin | Linux) ;;
  *)
    echo "install_test.sh only runs on Linux/macOS (official support matrix)." >&2
    exit 1
    ;;
esac

test_channel_from_configured_base
test_mirror_404_falls_back_to_github
test_mirror_500_does_not_fall_back
test_success_path
test_xdg_saved_index
test_download_base_override
test_download_source_rejects_credentials
test_checksum_mismatch
test_missing_checksum_entry
test_no_checksum_tool
test_idempotent_rerun
test_pinned_version
test_channel_defaults_to_stable
test_channel_canary
test_channel_env_and_flag_override
test_pinned_version_ignores_channel
test_invalid_channel
test_channel_missing_value
test_canary_pointer_missing
test_help_flag
test_unknown_argument
test_recommends_bare_kb_create_and_no_launch
test_atomic_missing_index_checksum
test_atomic_missing_index_download
test_atomic_index_checksum_mismatch
test_atomic_missing_required_sig
test_atomic_sig_checksum_mismatch
test_signed_index_saved_and_verified
test_atomic_empty_sig_rejected
test_atomic_unchecksummed_sig_rejected
test_atomic_mid_commit_rollback
test_atomic_rollback_failure_preserves_backups

echo ""
echo "── install.sh test summary ──"
echo "  passed: $PASS"
echo "  failed: $FAIL"

[ "$FAIL" -eq 0 ]
