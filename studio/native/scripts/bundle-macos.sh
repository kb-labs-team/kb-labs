#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TAURI_DIR="$ROOT/src-tauri"
TAURI_CONF="$TAURI_DIR/tauri.conf.json"

VERSION="${STUDIO_NATIVE_VERSION:-}"
CHANNEL="${STUDIO_NATIVE_CHANNEL:-canary}"
COMMIT_SHA="${STUDIO_NATIVE_COMMIT_SHA:-}"
CANDIDATE_ID="${STUDIO_NATIVE_CANDIDATE_ID:-}"
CANDIDATE_RUN_ID="${STUDIO_NATIVE_CANDIDATE_RUN_ID:-}"
BUNDLE_DIGEST="${STUDIO_NATIVE_BUNDLE_DIGEST:-}"
OUT_DIR="$ROOT/target/bundle"
CREATE_DMG="false"
CREATE_ARCHIVE="false"
SKIP_BUILD="false"
BIN_PATH_OVERRIDE="${STUDIO_NATIVE_BIN_PATH:-}"

usage() {
  cat <<'EOF'
Usage: bundle-macos.sh [options]

Options:
  --version <semver>            Bundle version (default: STUDIO_NATIVE_VERSION or tauri.conf.json)
  --channel <canary|stable>     Release channel for manifest (default: canary)
  --commit-sha <sha>            Source commit SHA for manifest (default: git HEAD)
  --candidate-id <id>           Optional candidate identifier (requires run id and bundle digest)
  --candidate-run-id <digits>   Optional candidate workflow run ID (digits)
  --bundle-digest <sha256>      Optional candidate bundle SHA-256 hex digest (64 lowercase hex)
  --out-dir <dir>               Output directory (default: studio/native/target/bundle)
  --dmg                         Create KB-Labs-Studio-<version>-macos-<arch>.dmg (macOS only)
  --archive                     Create KB-Labs-Studio-<version>-macos-<arch>.tar.gz
  --skip-build                  Skip cargo build --release and package existing binary
  -h, --help                    Show this help message

Environment:
  STUDIO_NATIVE_BIN_PATH        Path to prebuilt kb-labs-studio binary (implies --skip-build)
  APPLE_SIGNING_IDENTITY        Optional codesign identity (ad-hoc '-' when unset on macOS)
EOF
}

require_value() {
  local flag="$1"
  local value="${2-}"
  if [[ -z "$value" ]]; then
    echo "Missing value for $flag" >&2
    exit 1
  fi
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --version)
      require_value "$1" "${2-}"
      VERSION="$2"
      shift 2
      ;;
    --version=*)
      VERSION="${1#*=}"
      shift
      ;;
    --channel)
      require_value "$1" "${2-}"
      CHANNEL="$2"
      shift 2
      ;;
    --channel=*)
      CHANNEL="${1#*=}"
      shift
      ;;
    --commit-sha)
      require_value "$1" "${2-}"
      COMMIT_SHA="$2"
      shift 2
      ;;
    --commit-sha=*)
      COMMIT_SHA="${1#*=}"
      shift
      ;;
    --candidate-id)
      require_value "$1" "${2-}"
      CANDIDATE_ID="$2"
      shift 2
      ;;
    --candidate-id=*)
      CANDIDATE_ID="${1#*=}"
      shift
      ;;
    --candidate-run-id)
      require_value "$1" "${2-}"
      CANDIDATE_RUN_ID="$2"
      shift 2
      ;;
    --candidate-run-id=*)
      CANDIDATE_RUN_ID="${1#*=}"
      shift
      ;;
    --bundle-digest)
      require_value "$1" "${2-}"
      BUNDLE_DIGEST="$2"
      shift 2
      ;;
    --bundle-digest=*)
      BUNDLE_DIGEST="${1#*=}"
      shift
      ;;
    --out-dir)
      require_value "$1" "${2-}"
      OUT_DIR="$2"
      shift 2
      ;;
    --out-dir=*)
      OUT_DIR="${1#*=}"
      shift
      ;;
    --dmg)
      CREATE_DMG="true"
      shift
      ;;
    --archive)
      CREATE_ARCHIVE="true"
      shift
      ;;
    --skip-build)
      SKIP_BUILD="true"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

read_tauri_version() {
  if command -v node >/dev/null 2>&1; then
    node -e 'const fs = require("node:fs"); console.log(JSON.parse(fs.readFileSync(process.argv[1], "utf8")).version);' "$TAURI_CONF"
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c 'import json, sys; print(json.load(open(sys.argv[1], encoding="utf-8"))["version"])' "$TAURI_CONF"
  elif command -v jq >/dev/null 2>&1; then
    jq -r '.version' "$TAURI_CONF"
  else
    echo "Unable to read version from $TAURI_CONF (node, python3, or jq required)" >&2
    exit 1
  fi
}

if [[ -z "$VERSION" ]]; then
  VERSION="$(read_tauri_version)"
fi

if ! [[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[a-zA-Z0-9-]+(\.[a-zA-Z0-9-]+)*)?$ ]]; then
  echo "Invalid semver version: $VERSION" >&2
  exit 1
fi

if [[ "$CHANNEL" != "canary" && "$CHANNEL" != "stable" ]]; then
  echo "Invalid channel: $CHANNEL (expected canary or stable)" >&2
  exit 1
fi

if [[ -z "$COMMIT_SHA" ]]; then
  COMMIT_SHA="$(git -C "$ROOT" rev-parse HEAD 2>/dev/null || printf 'unknown')"
elif ! [[ "$COMMIT_SHA" =~ ^[0-9a-fA-F]{7,40}$ ]]; then
  echo "Invalid commit SHA: $COMMIT_SHA" >&2
  exit 1
fi

present_count=0
[[ -n "$CANDIDATE_ID" ]] && present_count=$((present_count + 1))
[[ -n "$CANDIDATE_RUN_ID" ]] && present_count=$((present_count + 1))
[[ -n "$BUNDLE_DIGEST" ]] && present_count=$((present_count + 1))

if [[ "$present_count" -ne 0 && "$present_count" -ne 3 ]]; then
  echo "candidate_id, candidate_run_id, and bundle_digest must all be set together" >&2
  exit 1
fi

if [[ "$present_count" -eq 3 ]]; then
  if ! [[ "$CANDIDATE_ID" =~ ^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$ ]]; then
    echo "Invalid candidate_id: $CANDIDATE_ID" >&2
    exit 1
  fi
  if ! [[ "$CANDIDATE_RUN_ID" =~ ^[0-9]+$ ]]; then
    echo "Invalid candidate_run_id: $CANDIDATE_RUN_ID" >&2
    exit 1
  fi
  if ! [[ "$BUNDLE_DIGEST" =~ ^[a-f0-9]{64}$ ]]; then
    echo "Invalid bundle_digest: $BUNDLE_DIGEST" >&2
    exit 1
  fi
fi

OS_NAME="$(uname -s)"
RAW_ARCH="$(uname -m)"
case "$RAW_ARCH" in
  arm64|aarch64) ARCH="arm64" ;;
  x86_64|amd64) ARCH="x64" ;;
  *) ARCH="$RAW_ARCH" ;;
esac

if [[ "$CREATE_DMG" == "true" && "$OS_NAME" != "Darwin" ]]; then
  echo "--dmg is only supported on macOS (current OS: $OS_NAME)" >&2
  exit 1
fi

mkdir -p "$OUT_DIR"
OUT_DIR="$(cd "$OUT_DIR" && pwd)"

APP_DIR="$OUT_DIR/KB Labs Studio.app"
CONTENTS_DIR="$APP_DIR/Contents"
MACOS_DIR="$CONTENTS_DIR/MacOS"
RESOURCES_DIR="$CONTENTS_DIR/Resources"
DMG_NAME="KB-Labs-Studio-${VERSION}-macos-${ARCH}.dmg"
ARCHIVE_NAME="KB-Labs-Studio-${VERSION}-macos-${ARCH}.tar.gz"
DMG_PATH="$OUT_DIR/$DMG_NAME"
ARCHIVE_PATH="$OUT_DIR/$ARCHIVE_NAME"
MANIFEST_NAME="studio-native-macos.json"
CHECKSUMS_NAME="studio-native-macos.sha256"
MANIFEST_PATH="$OUT_DIR/$MANIFEST_NAME"
CHECKSUMS_PATH="$OUT_DIR/$CHECKSUMS_NAME"

if [[ -n "$BIN_PATH_OVERRIDE" ]]; then
  SKIP_BUILD="true"
  BIN_PATH="$BIN_PATH_OVERRIDE"
else
  BIN_PATH="$TAURI_DIR/target/release/kb-labs-studio"
fi

if [[ "$SKIP_BUILD" != "true" ]]; then
  echo "[studio-native] Building release binary for macOS..."
  cargo build --release --manifest-path "$TAURI_DIR/Cargo.toml"
else
  echo "[studio-native] Skipping cargo build; packaging $BIN_PATH"
fi

if [[ ! -f "$BIN_PATH" || ! -x "$BIN_PATH" ]]; then
  echo "Expected executable binary at $BIN_PATH" >&2
  exit 1
fi

rm -rf "$APP_DIR"
rm -f "$DMG_PATH" "$ARCHIVE_PATH" "$MANIFEST_PATH" "$CHECKSUMS_PATH"
mkdir -p "$MACOS_DIR" "$RESOURCES_DIR"
cp "$BIN_PATH" "$MACOS_DIR/kb-labs-studio"
chmod +x "$MACOS_DIR/kb-labs-studio"

if [[ -f "$TAURI_DIR/icons/icon.icns" ]]; then
  cp "$TAURI_DIR/icons/icon.icns" "$RESOURCES_DIR/icon.icns"
fi

cat > "$CONTENTS_DIR/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key>
  <string>KB Labs Studio</string>
  <key>CFBundleDisplayName</key>
  <string>KB Labs Studio</string>
  <key>CFBundleIdentifier</key>
  <string>ru.kblabs.studio</string>
  <key>CFBundleVersion</key>
  <string>${VERSION}</string>
  <key>CFBundleShortVersionString</key>
  <string>${VERSION}</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleExecutable</key>
  <string>kb-labs-studio</string>
  <key>CFBundleIconFile</key>
  <string>icon.icns</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>LSMinimumSystemVersion</key>
  <string>12.0</string>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsLocalNetworking</key>
    <true/>
  </dict>
</dict>
</plist>
EOF

if [[ "$OS_NAME" == "Darwin" ]]; then
  if command -v plutil >/dev/null 2>&1; then
    plutil -lint "$CONTENTS_DIR/Info.plist"
  fi

  if [[ -n "${APPLE_SIGNING_IDENTITY:-}" ]]; then
    echo "[studio-native] Signing app bundle with APPLE_SIGNING_IDENTITY..."
    if [[ "$APPLE_SIGNING_IDENTITY" == "Developer ID Application:"* ]]; then
      codesign --force --deep --options runtime --timestamp --sign "$APPLE_SIGNING_IDENTITY" "$APP_DIR"
    else
      codesign --force --deep --sign "$APPLE_SIGNING_IDENTITY" "$APP_DIR"
    fi
  else
    echo "[studio-native] Ad-hoc signing app bundle..."
    codesign --force --deep --sign - "$APP_DIR"
  fi

  codesign --verify --deep --strict "$APP_DIR"
fi

compute_sha256() {
  local target="$1"
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$target" | awk '{print $1}'
  elif command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$target" | awk '{print $1}'
  else
    echo "Neither shasum nor sha256sum is available" >&2
    exit 1
  fi
}

ARTIFACTS_SPEC=""

if [[ "$CREATE_DMG" == "true" ]]; then
  echo "[studio-native] Creating DMG $DMG_PATH..."
  hdiutil create -volname "KB Labs Studio" -srcfolder "$APP_DIR" -ov -format UDZO "$DMG_PATH" >/dev/null
  ARTIFACTS_SPEC="${ARTIFACTS_SPEC}${DMG_NAME}|dmg"$'\n'
fi

if [[ "$CREATE_ARCHIVE" == "true" ]]; then
  echo "[studio-native] Creating archive $ARCHIVE_PATH..."
  COPYFILE_DISABLE=1 tar -C "$OUT_DIR" -czf "$ARCHIVE_PATH" "KB Labs Studio.app"
  ARTIFACTS_SPEC="${ARTIFACTS_SPEC}${ARCHIVE_NAME}|tar.gz"$'\n'
fi

write_manifest() {
  if command -v node >/dev/null 2>&1; then
    OUT_DIR="$OUT_DIR" \
    MANIFEST_PATH="$MANIFEST_PATH" \
    VERSION="$VERSION" \
    CHANNEL="$CHANNEL" \
    ARCH="$ARCH" \
    COMMIT_SHA="$COMMIT_SHA" \
    CANDIDATE_ID="$CANDIDATE_ID" \
    CANDIDATE_RUN_ID="$CANDIDATE_RUN_ID" \
    BUNDLE_DIGEST="$BUNDLE_DIGEST" \
    ARTIFACTS_SPEC="$ARTIFACTS_SPEC" \
    node -e '
      const crypto = require("node:crypto");
      const fs = require("node:fs");
      const path = require("node:path");
      const artifacts = [];
      for (const line of (process.env.ARTIFACTS_SPEC || "").split("\n")) {
        if (!line.trim()) continue;
        const [filename, kind] = line.split("|");
        const fullPath = path.join(process.env.OUT_DIR, filename);
        const data = fs.readFileSync(fullPath);
        artifacts.push({
          filename,
          kind,
          sha256: crypto.createHash("sha256").update(data).digest("hex"),
          sizeBytes: fs.statSync(fullPath).size,
        });
      }
      const manifest = {
        schema: "kb.studio-native-release/v1",
        version: process.env.VERSION,
        channel: process.env.CHANNEL,
        arch: process.env.ARCH,
        commitSha: process.env.COMMIT_SHA,
      };
      if (process.env.CANDIDATE_ID) {
        manifest.candidateId = process.env.CANDIDATE_ID;
        manifest.candidateRunId = process.env.CANDIDATE_RUN_ID;
        manifest.bundleDigest = process.env.BUNDLE_DIGEST;
      }
      manifest.artifacts = artifacts;
      fs.writeFileSync(process.env.MANIFEST_PATH, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    '
  elif command -v python3 >/dev/null 2>&1; then
    OUT_DIR="$OUT_DIR" \
    MANIFEST_PATH="$MANIFEST_PATH" \
    VERSION="$VERSION" \
    CHANNEL="$CHANNEL" \
    ARCH="$ARCH" \
    COMMIT_SHA="$COMMIT_SHA" \
    CANDIDATE_ID="$CANDIDATE_ID" \
    CANDIDATE_RUN_ID="$CANDIDATE_RUN_ID" \
    BUNDLE_DIGEST="$BUNDLE_DIGEST" \
    ARTIFACTS_SPEC="$ARTIFACTS_SPEC" \
    python3 - <<'PY'
import hashlib, json, os
out_dir = os.environ["OUT_DIR"]
artifacts = []
for line in os.environ.get("ARTIFACTS_SPEC", "").splitlines():
    if not line.strip():
        continue
    filename, kind = line.split("|", 1)
    full_path = os.path.join(out_dir, filename)
    h = hashlib.sha256()
    with open(full_path, "rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    artifacts.append({
        "filename": filename,
        "kind": kind,
        "sha256": h.hexdigest(),
        "sizeBytes": os.path.getsize(full_path),
    })
manifest = {
    "schema": "kb.studio-native-release/v1",
    "version": os.environ["VERSION"],
    "channel": os.environ["CHANNEL"],
    "arch": os.environ["ARCH"],
    "commitSha": os.environ["COMMIT_SHA"],
}
if os.environ.get("CANDIDATE_ID"):
    manifest["candidateId"] = os.environ["CANDIDATE_ID"]
    manifest["candidateRunId"] = os.environ["CANDIDATE_RUN_ID"]
    manifest["bundleDigest"] = os.environ["BUNDLE_DIGEST"]
manifest["artifacts"] = artifacts
with open(os.environ["MANIFEST_PATH"], "w", encoding="utf-8") as f:
    json.dump(manifest, f, indent=2)
    f.write("\n")
PY
  else
    echo "Neither node nor python3 is available to write $MANIFEST_PATH" >&2
    exit 1
  fi
}

write_manifest

: > "$CHECKSUMS_PATH"
if [[ "$CREATE_DMG" == "true" ]]; then
  printf '%s  %s\n' "$(compute_sha256 "$DMG_PATH")" "$DMG_NAME" >> "$CHECKSUMS_PATH"
fi
if [[ "$CREATE_ARCHIVE" == "true" ]]; then
  printf '%s  %s\n' "$(compute_sha256 "$ARCHIVE_PATH")" "$ARCHIVE_NAME" >> "$CHECKSUMS_PATH"
fi
printf '%s  %s\n' "$(compute_sha256 "$MANIFEST_PATH")" "$MANIFEST_NAME" >> "$CHECKSUMS_PATH"

echo "[studio-native] Packaged $APP_DIR (manifest: $MANIFEST_PATH)"
