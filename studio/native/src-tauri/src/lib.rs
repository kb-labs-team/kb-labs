#[cfg(not(target_os = "ios"))]
use std::ffi::OsStr;
#[cfg(not(target_os = "ios"))]
use std::path::{Path, PathBuf};
#[cfg(not(target_os = "ios"))]
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

mod platform;

pub const LAUNCHER_URL: &str = "tauri://localhost/?switch=1";
pub const LOCAL_STUDIO_URL: &str = "http://localhost:3000";
pub const KB_CREATE_INSTALL_COMMAND: &str = "curl -fsSL https://kblabs.ru/install.sh | sh";
pub const NATIVE_RELEASE_DOWNLOAD_URL: &str = "https://releases.kblabs.ru/studio-native";
pub const NATIVE_APP_VERSION: &str = env!("CARGO_PKG_VERSION");
const MIN_ZOOM: f64 = 0.7;
const MAX_ZOOM: f64 = 1.6;
const ZOOM_STEP: f64 = 0.1;

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalInstallerInfo {
    pub installed: bool,
    pub binary_path: Option<String>,
    pub install_command: String,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalStartResult {
    pub ok: bool,
    pub message: String,
    pub studio_url: String,
}

/// Strictly allowlist canonical `kb-create` product preset IDs.
pub fn validate_local_preset(preset: &str) -> Result<&'static str, &'static str> {
    match preset {
        "ai-control-plane" => Ok("ai-control-plane"),
        "custom-plugins" => Ok("custom-plugins"),
        "git-release" => Ok("git-release"),
        "team-gateway" => Ok("team-gateway"),
        "minimal" => Ok("minimal"),
        _ => Err("Unsupported local preset ID"),
    }
}

#[cfg(not(target_os = "ios"))]
fn local_install_args(preset: &'static str) -> [&'static str; 4] {
    ["install", "--preset", preset, "--no-open"]
}

#[cfg(not(target_os = "ios"))]
fn find_kb_create_binary_in(home: Option<&Path>, path_var: Option<&OsStr>) -> Option<PathBuf> {
    if let Some(home_dir) = home {
        let local_bin = home_dir.join(".local").join("bin").join("kb-create");
        if local_bin.is_file() {
            return Some(local_bin);
        }
    }

    if let Some(paths) = path_var {
        for dir in std::env::split_paths(paths) {
            if dir.as_os_str().is_empty() {
                continue;
            }
            let candidate = dir.join("kb-create");
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }

    None
}

/// Locate the `kb-create` binary in `$HOME/.local/bin/kb-create` first, then `PATH`.
#[cfg(not(target_os = "ios"))]
pub fn find_kb_create_binary() -> Option<PathBuf> {
    let home = std::env::var_os("HOME").map(PathBuf::from);
    let path_var = std::env::var_os("PATH");
    find_kb_create_binary_in(home.as_deref(), path_var.as_deref())
}

#[cfg(not(target_os = "ios"))]
fn kb_create_log_path_hint() -> String {
    if let Some(data_home) = std::env::var_os("XDG_DATA_HOME").filter(|v| !v.is_empty()) {
        return PathBuf::from(data_home)
            .join("kb-create")
            .join("logs")
            .join("kb-create.jsonl")
            .display()
            .to_string();
    }
    if let Some(home) = std::env::var_os("HOME").filter(|v| !v.is_empty()) {
        return PathBuf::from(home)
            .join(".local")
            .join("share")
            .join("kb-create")
            .join("logs")
            .join("kb-create.jsonl")
            .display()
            .to_string();
    }
    "~/.local/share/kb-create/logs/kb-create.jsonl".to_string()
}

#[cfg(not(target_os = "ios"))]
fn tail_output(bytes: &[u8], max_lines: usize, max_chars: usize) -> String {
    let text = String::from_utf8_lossy(bytes);
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let lines: Vec<&str> = trimmed.lines().collect();
    let start = lines.len().saturating_sub(max_lines);
    let joined = lines[start..].join("\n");
    if joined.chars().count() <= max_chars {
        return joined;
    }
    let skip = joined.chars().count().saturating_sub(max_chars);
    joined.chars().skip(skip).collect()
}

/// Allow navigation only to the bundled launcher (`tauri://localhost`),
/// credential-free `http://`/`https://` Studio origins, or `about:blank`.
/// Note: Tauri IPC ACL still denies all commands on non-loopback remote origins.
pub fn is_allowed_navigation_url(url: &tauri::Url) -> bool {
    if url.as_str() == "about:blank" {
        return true;
    }
    match url.scheme() {
        "tauri" => url.host_str() == Some("localhost"),
        "http" | "https" => url.has_host() && url.username().is_empty() && url.password().is_none(),
        _ => false,
    }
}

/// Validate and normalize a user-supplied Studio server URL.
/// Only `http://` and `https://` URLs without embedded credentials are permitted.
pub fn normalize_server_url(raw: &str) -> Result<String, &'static str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Server URL must not be empty");
    }

    let (scheme, rest) = trimmed
        .split_once("://")
        .ok_or("URL must include http:// or https://")?;

    let scheme_lower = scheme.to_ascii_lowercase();
    if scheme_lower != "http" && scheme_lower != "https" {
        return Err("Only http:// and https:// URLs are supported");
    }

    let authority = rest.split('/').next().unwrap_or("");
    if authority.is_empty() {
        return Err("URL must include a host");
    }
    if authority.contains('@') {
        return Err("Embedded credentials in URLs are not allowed");
    }

    let without_fragment = trimmed.split('#').next().unwrap_or(trimmed);
    Ok(without_fragment.trim_end_matches('/').to_string())
}

fn normalize_platform(platform: &str) -> &'static str {
    match platform {
        "ios" => "ios",
        "windows" => "windows",
        "linux" => "linux",
        _ => "macos",
    }
}

fn mod_key_for_platform(platform: &str) -> &'static str {
    match platform {
        "macos" | "ios" => "meta",
        _ => "ctrl",
    }
}

/// Build the initialization script injected into every page loaded by the native shell.
/// Exposes `window.__KB_HOST__` matching `@kb-labs/studio-hooks`'s `StudioHostBridge`.
pub fn build_host_bridge_script(platform: &str) -> String {
    let safe_platform = normalize_platform(platform);
    let mod_key = mod_key_for_platform(safe_platform);

    format!(
        r#"(function () {{
  if (window.__KB_HOST__ && window.__KB_HOST__.isNative) {{
    return;
  }}

  const openExternal = function (url) {{
    try {{
      const parsed = new URL(String(url));
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {{
        return Promise.resolve();
      }}
      const opener = window.__TAURI__ && window.__TAURI__.opener;
      if (opener && typeof opener.openUrl === 'function') {{
        return Promise.resolve(opener.openUrl(parsed.toString())).catch(function () {{
          window.open(parsed.toString(), '_blank', 'noopener,noreferrer');
        }});
      }}
      window.open(parsed.toString(), '_blank', 'noopener,noreferrer');
    }} catch (_err) {{}}
    return Promise.resolve();
  }};

  const copyText = async function (text) {{
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {{
      try {{
        await navigator.clipboard.writeText(String(text));
        return true;
      }} catch (_err) {{
        return false;
      }}
    }}
    return false;
  }};

  const openServerSwitcher = function () {{
    window.location.assign('{launcher}');
  }};

  const setLocale = function (locale) {{
    if (locale !== 'en' && locale !== 'ru') {{
      return Promise.reject(new Error('Unsupported native locale'));
    }}
    const invoke = window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke;
    if (typeof invoke === 'function') {{
      return invoke('set_locale', {{ locale }});
    }}
    return Promise.resolve();
  }};

  const getAppUpdateStatus = function () {{
    const invoke = window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke;
    if (typeof invoke === 'function') {{
      return invoke('get_app_update_status');
    }}
    return Promise.resolve({{
      available: false,
      currentVersion: '{app_version}',
      canInstall: false,
      downloadUrl: '{download_url}',
    }});
  }};

  const requestAppUpdate = function () {{
    // Remote Studio content may only REQUEST a native-owned confirmation flow;
    // it can never select artifact URLs, signatures, channels, or relaunch directly (ADR-0073).
    const invoke = window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke;
    if (typeof invoke === 'function') {{
      return invoke('request_app_update');
    }}
    return Promise.resolve();
  }};

  window.__KB_HOST__ = {{
    platform: '{platform}',
    isNative: true,
    modKey: '{mod_key}',
    locale: navigator.language || 'en',
    serverUrl: window.location.origin,
    appVersion: '{app_version}',
    openExternal,
    copyText,
    openServerSwitcher,
    setLocale,
    getAppUpdateStatus,
    requestAppUpdate,
  }};

  window.addEventListener('keydown', function (event) {{
    if (event.defaultPrevented) {{
      return;
    }}
    if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.code === 'KeyS') {{
      event.preventDefault();
      openServerSwitcher();
    }}
  }});
}})();"#,
        launcher = LAUNCHER_URL,
        platform = safe_platform,
        mod_key = mod_key,
        app_version = NATIVE_APP_VERSION,
        download_url = NATIVE_RELEASE_DOWNLOAD_URL
    )
}

fn clamp_zoom(value: f64) -> f64 {
    let rounded = (value * 10.0).round() / 10.0;
    rounded.clamp(MIN_ZOOM, MAX_ZOOM)
}

#[derive(Debug, Clone, serde::Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NativeAppUpdateStatus {
    pub available: bool,
    pub current_version: String,
    pub latest_version: Option<String>,
    pub can_install: bool,
    pub fallback_reason: Option<String>,
    pub download_url: String,
}

/// Evaluate whether this native bundle supports in-place self-update.
/// Read-only mounts (e.g. `.dmg` / `/Volumes/...`) and iOS fall back to
/// opening the pinned release download URL.
pub fn evaluate_native_update_policy(platform: &str, bundle_path: Option<&str>) -> (bool, Option<String>) {
    if platform == "ios" {
        return (
            false,
            Some("Updates on iOS are distributed through the app release channel.".to_string()),
        );
    }
    if let Some(p) = bundle_path {
        if p.starts_with("/Volumes/") || p.contains(".dmg") {
            return (
                false,
                Some("Move KB Labs Studio to /Applications to enable in-place updates.".to_string()),
            );
        }
    }
    (true, None)
}

#[tauri::command]
fn get_app_update_status() -> NativeAppUpdateStatus {
    let exe_path = std::env::current_exe().ok().map(|p| p.display().to_string());
    let platform = if cfg!(target_os = "ios") {
        "ios"
    } else if cfg!(target_os = "windows") {
        "windows"
    } else if cfg!(target_os = "linux") {
        "linux"
    } else {
        "macos"
    };
    let (can_install, fallback_reason) = evaluate_native_update_policy(platform, exe_path.as_deref());
    NativeAppUpdateStatus {
        available: false,
        current_version: NATIVE_APP_VERSION.to_string(),
        latest_version: None,
        can_install,
        fallback_reason,
        download_url: NATIVE_RELEASE_DOWNLOAD_URL.to_string(),
    }
}

#[tauri::command]
fn request_app_update() -> std::result::Result<String, String> {
    // Intentionally takes NO arguments from the WebView so remote Studio origins
    // can never supply URLs, signatures, channels, or shell commands (ADR-0073 §5).
    Ok("native-confirmation-required".to_string())
}

#[tauri::command]
fn set_locale(app: tauri::AppHandle, locale: String) -> std::result::Result<(), String> {
    let normalized = match locale.as_str() {
        "en" | "ru" => locale.as_str(),
        _ => return Err("Unsupported locale".to_string()),
    };
    if let Ok(Some(menu)) = platform::rebuild_menu_for_locale(&app, normalized) {
        app.set_menu(menu).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
fn check_local_installer() -> LocalInstallerInfo {
    #[cfg(not(target_os = "ios"))]
    {
        let found = find_kb_create_binary();
        LocalInstallerInfo {
            installed: found.is_some(),
            binary_path: found.map(|p| p.display().to_string()),
            install_command: KB_CREATE_INSTALL_COMMAND.to_string(),
        }
    }
    #[cfg(target_os = "ios")]
    {
        LocalInstallerInfo {
            installed: false,
            binary_path: None,
            install_command: KB_CREATE_INSTALL_COMMAND.to_string(),
        }
    }
}

#[tauri::command]
async fn start_local_studio(preset: String) -> std::result::Result<LocalStartResult, String> {
    let valid_preset = validate_local_preset(&preset).map_err(|e| e.to_string())?;

    #[cfg(target_os = "ios")]
    {
        let _ = valid_preset;
        return Err("Starting a local KB Labs instance is only supported on desktop.".to_string());
    }

    #[cfg(not(target_os = "ios"))]
    {
        let binary_path = find_kb_create_binary().ok_or_else(|| {
            format!(
                "kb-create is not installed. Run `{KB_CREATE_INSTALL_COMMAND}` and check again."
            )
        })?;
        let log_hint = kb_create_log_path_hint();

        tauri::async_runtime::spawn_blocking(move || {
            let output = Command::new(&binary_path)
                .args(local_install_args(valid_preset))
                .stdin(Stdio::null())
                .output()
                .map_err(|err| {
                    format!(
                        "Failed to start {} ({err}). Check logs at {log_hint} (or ~/.kb/logs/kb-create.jsonl).",
                        binary_path.display()
                    )
                })?;

            if !output.status.success() {
                let stderr_tail = tail_output(&output.stderr, 12, 1200);
                let stdout_tail = tail_output(&output.stdout, 12, 1200);
                let detail = if !stderr_tail.is_empty() {
                    stderr_tail
                } else {
                    stdout_tail
                };
                let status_label = output
                    .status
                    .code()
                    .map(|c| format!("exit code {c}"))
                    .unwrap_or_else(|| "terminated by signal".to_string());
                if detail.is_empty() {
                    return Err(format!(
                        "kb-create failed ({status_label}). Check logs at {log_hint} (or ~/.kb/logs/kb-create.jsonl)."
                    ));
                }
                return Err(format!(
                    "kb-create failed ({status_label}): {detail}\nLogs: {log_hint} (or ~/.kb/logs/kb-create.jsonl)."
                ));
            }

            let message = if valid_preset == "minimal" {
                "Minimal CLI setup completed.".to_string()
            } else {
                "Local Studio started.".to_string()
            };

            Ok(LocalStartResult {
                ok: true,
                message,
                studio_url: LOCAL_STUDIO_URL.to_string(),
            })
        })
        .await
        .map_err(|err| format!("Local startup task failed: {err}"))?
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let platform = platform::platform_id();
    let init_script = build_host_bridge_script(platform);
    let zoom_state = Arc::new(Mutex::new(1.0_f64));

    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            set_locale,
            check_local_installer,
            start_local_studio,
            get_app_update_status,
            request_app_update
        ])
        .setup(move |app| {
            if let Some(menu) = platform::build_menu(app)? {
                app.set_menu(menu)?;
                let zoom_state = Arc::clone(&zoom_state);
                app.on_menu_event(move |app_handle, event| {
                    if let Some(window) = app_handle.get_webview_window("main") {
                        match event.id().as_ref() {
                            "switch-server" => {
                                let _ = window.eval(&format!(
                                    "window.location.assign('{LAUNCHER_URL}');"
                                ));
                            }
                            "reload" => {
                                let _ = window.eval("window.location.reload();");
                            }
                            "nav-back" => {
                                let _ = window.eval("window.history.back();");
                            }
                            "nav-forward" => {
                                let _ = window.eval("window.history.forward();");
                            }
                            "open-settings" => {
                                let _ = window.eval(
                                    "window.dispatchEvent(new CustomEvent('kb-studio:command',{detail:{id:'open-settings'}}));",
                                );
                            }
                            "toggle-sidebar" => {
                                let _ = window.eval(
                                    "window.dispatchEvent(new CustomEvent('kb-studio:command',{detail:{id:'toggle-sidebar'}}));",
                                );
                            }
                            "zoom-in" => {
                                if let Ok(mut zoom) = zoom_state.lock() {
                                    *zoom = clamp_zoom(*zoom + ZOOM_STEP);
                                    let _ = window.set_zoom(*zoom);
                                }
                            }
                            "zoom-out" => {
                                if let Ok(mut zoom) = zoom_state.lock() {
                                    *zoom = clamp_zoom(*zoom - ZOOM_STEP);
                                    let _ = window.set_zoom(*zoom);
                                }
                            }
                            "zoom-reset" => {
                                if let Ok(mut zoom) = zoom_state.lock() {
                                    *zoom = 1.0;
                                    let _ = window.set_zoom(*zoom);
                                }
                            }
                            _ => {}
                        }
                    }
                });
            }

            let mut win_builder =
                WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                    .initialization_script(&init_script)
                    .on_navigation(is_allowed_navigation_url)
                    .on_new_window(|url, _features| {
                        if matches!(url.scheme(), "http" | "https") && is_allowed_navigation_url(&url) {
                            let _ = tauri_plugin_opener::open_url(url.as_str(), None::<&str>);
                        }
                        tauri::webview::NewWindowResponse::Deny
                    });

            #[cfg(not(mobile))]
            {
                win_builder = win_builder
                    .title("KB Labs Studio")
                    .inner_size(1280.0, 840.0)
                    .min_inner_size(390.0, 600.0)
                    .resizable(true);
            }

            let window = win_builder.build()?;
            platform::configure_webview(&window);
            Ok(())
        });

    builder
        .run(tauri::generate_context!())
        .expect("error while running KB Labs Studio native shell");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_valid_http_and_https_urls() {
        assert_eq!(
            normalize_server_url("http://localhost:3000/"),
            Ok("http://localhost:3000".to_string())
        );
        assert_eq!(
            normalize_server_url("  https://studio.example.com///#top "),
            Ok("https://studio.example.com".to_string())
        );
    }

    // case: S-411.4
    #[test]
    fn navigation_guard_allows_only_safe_origins_and_blocks_dangerous_schemes() {
        for allowed in [
            "about:blank",
            "tauri://localhost/?switch=1",
            "http://localhost:3000/dashboard",
            "http://127.0.0.1:3000/",
            "https://studio.example.com/app",
        ] {
            let parsed = tauri::Url::parse(allowed).expect("valid url");
            assert!(
                is_allowed_navigation_url(&parsed),
                "expected navigation to be allowed: {allowed}"
            );
        }

        for rejected in [
            "about:srcdoc",
            "tauri://evil.example/",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "data:text/html,<script>alert(1)</script>",
            "ftp://example.com/file",
            "mailto:user@example.com",
            "https://user:pass@studio.example.com/",
            "https://user@studio.example.com/",
            "https://:pass@studio.example.com/",
        ] {
            let parsed = tauri::Url::parse(rejected).expect("valid url");
            assert!(
                !is_allowed_navigation_url(&parsed),
                "expected navigation to be blocked: {rejected}"
            );
        }
    }

    #[test]
    fn rejects_invalid_or_unsafe_urls() {
        assert!(normalize_server_url("").is_err());
        assert!(normalize_server_url("studio.example.com").is_err());
        assert!(normalize_server_url("javascript:alert(1)").is_err());
        assert!(normalize_server_url("file:///etc/passwd").is_err());
        assert!(normalize_server_url("https://user:pass@studio.example.com").is_err());
    }

    #[test]
    fn bridge_script_targets_all_supported_and_planned_platforms() {
        let mac = build_host_bridge_script("macos");
        assert!(mac.contains("platform: 'macos'"));
        assert!(mac.contains("modKey: 'meta'"));
        assert!(mac.contains("isNative: true"));
        assert!(mac.contains("event.code === 'KeyS'"));

        let ios = build_host_bridge_script("ios");
        assert!(ios.contains("platform: 'ios'"));
        assert!(ios.contains("modKey: 'meta'"));

        let windows = build_host_bridge_script("windows");
        assert!(windows.contains("platform: 'windows'"));
        assert!(windows.contains("modKey: 'ctrl'"));

        let linux = build_host_bridge_script("linux");
        assert!(linux.contains("platform: 'linux'"));
        assert!(linux.contains("modKey: 'ctrl'"));

        let fallback = build_host_bridge_script("unknown");
        assert!(fallback.contains("platform: 'macos'"));
    }

    #[test]
    fn clamps_zoom_factor_safely() {
        assert_eq!(clamp_zoom(0.5), 0.7);
        assert_eq!(clamp_zoom(2.0), 1.6);
        assert_eq!(clamp_zoom(1.1000000000000001), 1.1);
    }

    // case: S-411.2
    #[test]
    fn validate_local_preset_accepts_only_canonical_ids() {
        for preset in [
            "ai-control-plane",
            "custom-plugins",
            "git-release",
            "team-gateway",
            "minimal",
        ] {
            assert_eq!(validate_local_preset(preset), Ok(preset));
        }

        for rejected in [
            "",
            "unknown",
            "minimal; rm -rf /",
            "../x",
            "ai-control-plane ",
            "AI-CONTROL-PLANE",
        ] {
            assert!(
                validate_local_preset(rejected).is_err(),
                "expected preset {rejected:?} to be rejected"
            );
        }
    }

    // case: S-411.2
    #[cfg(not(target_os = "ios"))]
    #[test]
    fn local_install_args_use_confirmed_non_interactive_flags() {
        assert_eq!(
            local_install_args("ai-control-plane"),
            ["install", "--preset", "ai-control-plane", "--no-open"]
        );
    }

    // case: S-411.3
    #[cfg(not(target_os = "ios"))]
    #[test]
    fn find_kb_create_binary_in_checks_local_bin_then_path() {
        use std::fs;
        use std::time::{SystemTime, UNIX_EPOCH};

        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let root = std::env::temp_dir().join(format!("kb-launcher-test-{unique}"));
        let home_bin = root.join("home").join(".local").join("bin");
        let path_bin = root.join("path-bin");
        fs::create_dir_all(&home_bin).expect("create home bin");
        fs::create_dir_all(&path_bin).expect("create path bin");

        let path_candidate = path_bin.join("kb-create");
        fs::write(&path_candidate, b"#!/bin/sh\n").expect("write path binary");
        assert_eq!(
            find_kb_create_binary_in(
                Some(&root.join("home")),
                Some(path_bin.as_os_str())
            ),
            Some(path_candidate)
        );

        let home_candidate = home_bin.join("kb-create");
        fs::write(&home_candidate, b"#!/bin/sh\n").expect("write home binary");
        assert_eq!(
            find_kb_create_binary_in(
                Some(&root.join("home")),
                Some(path_bin.as_os_str())
            ),
            Some(home_candidate)
        );

        assert_eq!(
            find_kb_create_binary_in(Some(&root.join("empty-home")), None),
            None
        );

        let _ = fs::remove_dir_all(&root);
    }

    // case: S-474.11
    #[test]
    fn capabilities_never_grant_updater_or_process_to_remote_origins() {
        let cap_json = include_str!("../capabilities/default.json");
        let parsed: serde_json::Value = serde_json::from_str(cap_json).expect("valid json");
        assert_eq!(parsed.get("local").and_then(|v| v.as_bool()), Some(true));
        let serialized = cap_json.to_ascii_lowercase();
        assert!(
            !serialized.contains("updater:"),
            "default.json must never grant updater permissions"
        );
        assert!(
            !serialized.contains("process:"),
            "default.json must never grant process permissions"
        );
        assert!(
            parsed.get("remote").is_none(),
            "default.json must not declare remote URL capabilities"
        );
    }

    // case: S-474.11
    #[test]
    fn host_bridge_exposes_isolated_read_only_update_contract() {
        let script = build_host_bridge_script("macos");
        assert!(script.contains("appVersion:"));
        assert!(script.contains("getAppUpdateStatus"));
        assert!(script.contains("requestAppUpdate"));
        assert!(script.contains("invoke('request_app_update')"));
        assert!(!script.contains("installAppUpdate("));

        let (ios_ok, ios_reason) = evaluate_native_update_policy("ios", None);
        assert!(!ios_ok);
        assert!(ios_reason.is_some());

        let (dmg_ok, dmg_reason) =
            evaluate_native_update_policy("macos", Some("/Volumes/KB Labs Studio/KB Labs Studio.app"));
        assert!(!dmg_ok);
        assert!(dmg_reason.is_some());

        let (app_ok, app_reason) =
            evaluate_native_update_policy("macos", Some("/Applications/KB Labs Studio.app"));
        assert!(app_ok);
        assert!(app_reason.is_none());
    }
}
