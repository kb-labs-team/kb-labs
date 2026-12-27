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

## Security

- **Split capabilities (no wildcard HTTPS remote access):**
  - `src-tauri/capabilities/default.json` applies only to the local bundled launcher (`local: true`, no `remote` URLs) and grants only `opener:allow-open-url` scoped to `http://*` and `https://*`.
  - `src-tauri/capabilities/loopback.json` applies only to explicit loopback Studio origins (`local: false`, `http://localhost:*/*` and `http://127.0.0.1:*/*`) and grants only `opener:allow-open-url` scoped to `http://*` and `https://*`.
  - Neither capability grants `https://*/*`, `core:default`, or `opener:default` (no `reveal_item_in_dir`, `open_path`, `mailto:*`, or `tel:*`). Remote VPS/Tailscale HTTPS Studio origins still load as first-party web pages, but receive zero Tauri IPC privileges (`openExternal` falls back to `window.open(..., '_blank', 'noopener,noreferrer')`).
- **`withGlobalTauri: true`:** Retained intentionally because there is no bundler step or `@tauri-apps/api` dependency—both `launcher/app.js` and the injected `window.__KB_HOST__` bridge in `src-tauri/src/lib.rs` invoke `window.__TAURI__.core.invoke` and `window.__TAURI__.opener.openUrl`. `studio/app/` accesses only `window.__KB_HOST__`.
- **Content Security Policy & navigation guard:** `tauri.conf.json` sets a restrictive `security.csp` on the bundled launcher (`script-src 'self'`, `style-src 'self'`, `object-src 'none'`, `base-uri 'self'`, `form-action 'self'`, `frame-ancestors 'none'`; `connect-src` allows `ipc: http://ipc.localhost http: https:` so the launcher can probe user-saved Studio URLs). `on_navigation` in `src-tauri/src/lib.rs` permits only `about:blank`, `tauri://localhost`, and credential-free `http://`/`https://` URLs with a host.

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
