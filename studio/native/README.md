# KB Labs Studio Native Client (Tauri v2 — macOS & iOS)

Thin native wrapper for KB Labs Studio supporting **macOS** and **iOS**.

## Architecture

- Bundles a lightweight local **Server Switcher** (`launcher/`), keeping saved local and remote Studio URLs (`http://localhost:3000`, Tailscale/VPS HTTPS origins).
- Loads the real Studio origin directly in `WKWebView` so cookie-based sessions remain first-party and Module Federation plugin remotes load dynamically without rebuilding the native app.
- Injects `window.__KB_HOST__` (`StudioHostBridge`) exposing:
  - `platform` (`'macos'` or `'ios'`)
  - `isNative: true`
  - `serverUrl`
  - `openExternal(url)` (delegated to `tauri-plugin-opener`)
  - `copyText(text)`
  - `openServerSwitcher()` (also bound to `Cmd+Shift+S` and the macOS menu bar)

## macOS (works immediately with Rust toolchain)

```bash
# Unit tests
cargo test --manifest-path src-tauri/Cargo.toml

# Run in dev
cargo run --manifest-path src-tauri/Cargo.toml

# Build standalone .app bundle
bash scripts/bundle-macos.sh
# Output: target/bundle/KB Labs Studio.app
```

## iOS (requires Xcode.app)

```bash
# 1. Install Xcode.app from the App Store and select it
sudo xcode-select -s /Applications/Xcode.app/Contents/Developer
sudo xcodebuild -license accept

# 2. Initialize targets and Tauri iOS project
bash scripts/ios-setup.sh

# 3. Launch in iOS Simulator or on device
cargo tauri ios dev
```
