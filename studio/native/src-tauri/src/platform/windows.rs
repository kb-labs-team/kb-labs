use tauri::menu::Menu;
use tauri::{App, Result, Runtime, WebviewWindow};

use super::desktop_common;

pub fn configure_webview<R: Runtime>(_window: &WebviewWindow<R>) {
    // Future Windows release hook: WebView2 settings (e.g. swipe navigation via
    // ICoreWebView2Settings6::SetIsSwipeNavigationEnabled) live here.
}

pub fn build_menu<R: Runtime>(app: &App<R>) -> Result<Menu<R>> {
    desktop_common::build_desktop_menu(app)
}
