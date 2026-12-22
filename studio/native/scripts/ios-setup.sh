#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"

if ! xcodebuild -version >/dev/null 2>&1; then
  echo "Full Xcode.app is required for iOS builds." >&2
  echo "Install Xcode from the App Store, then run:" >&2
  echo "  sudo xcode-select -s /Applications/Xcode.app/Contents/Developer" >&2
  echo "  sudo xcodebuild -license accept" >&2
  exit 1
fi

rustup target add aarch64-apple-ios aarch64-apple-ios-sim

if ! cargo tauri --version >/dev/null 2>&1; then
  cargo install tauri-cli --version "^2" --locked
fi

cd "$ROOT"
if [[ ! -d "src-tauri/gen/apple" ]]; then
  cargo tauri ios init
fi

echo "iOS project ready. Run: cd $ROOT && cargo tauri ios dev"
