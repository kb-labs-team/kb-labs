use std::sync::{Arc, Mutex};
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

mod platform;

pub const LAUNCHER_URL: &str = "tauri://localhost/?switch=1";
const MIN_ZOOM: f64 = 0.7;
const MAX_ZOOM: f64 = 1.6;
const ZOOM_STEP: f64 = 0.1;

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
        return opener.openUrl(parsed.toString());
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

  window.__KB_HOST__ = {{
    platform: '{platform}',
    isNative: true,
    modKey: '{mod_key}',
    locale: navigator.language || 'en',
    serverUrl: window.location.origin,
    openExternal,
    copyText,
    openServerSwitcher,
    setLocale,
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
        mod_key = mod_key
    )
}

fn clamp_zoom(value: f64) -> f64 {
    let rounded = (value * 10.0).round() / 10.0;
    rounded.clamp(MIN_ZOOM, MAX_ZOOM)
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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let platform = platform::platform_id();
    let init_script = build_host_bridge_script(platform);
    let zoom_state = Arc::new(Mutex::new(1.0_f64));

    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![set_locale])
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
                    .initialization_script(&init_script);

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
}
