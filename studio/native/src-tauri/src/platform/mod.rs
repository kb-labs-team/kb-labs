use tauri::menu::Menu;
use tauri::{App, Result, Runtime, WebviewWindow};

#[cfg(target_os = "macos")]
mod macos;

#[cfg(target_os = "ios")]
mod ios;

#[cfg(any(target_os = "windows", target_os = "linux"))]
mod desktop_common;

#[cfg(target_os = "windows")]
mod windows;

#[cfg(target_os = "linux")]
mod linux;

/// Canonical platform identifier exposed through `window.__KB_HOST__.platform`.
pub fn platform_id() -> &'static str {
    if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(target_os = "ios") {
        "ios"
    } else if cfg!(target_os = "windows") {
        "windows"
    } else {
        "linux"
    }
}

/// Apply native webview enhancements (such as back/forward navigation gestures).
pub fn configure_webview<R: Runtime>(window: &WebviewWindow<R>) {
    #[cfg(target_os = "macos")]
    macos::configure_webview(window);

    #[cfg(target_os = "ios")]
    ios::configure_webview(window);

    #[cfg(target_os = "windows")]
    windows::configure_webview(window);

    #[cfg(target_os = "linux")]
    linux::configure_webview(window);
}

/// Build the platform-native application menu bar, if the OS uses one.
pub fn build_menu<R: Runtime>(app: &App<R>) -> Result<Option<Menu<R>>> {
    #[cfg(target_os = "macos")]
    return macos::build_menu(app).map(Some);

    #[cfg(target_os = "ios")]
    return ios::build_menu(app);

    #[cfg(target_os = "windows")]
    return windows::build_menu(app).map(Some);

    #[cfg(target_os = "linux")]
    return linux::build_menu(app).map(Some);
}

/// Rebuild the native application menu for an allowlisted locale ID (`en` or `ru`).
#[allow(unused_variables)]
pub fn rebuild_menu_for_locale<R: Runtime>(
    app: &tauri::AppHandle<R>,
    locale: &str,
) -> Result<Option<Menu<R>>> {
    #[cfg(target_os = "macos")]
    return macos::build_menu_for_locale(app, locale).map(Some);

    #[cfg(not(target_os = "macos"))]
    return Ok(None);
}
