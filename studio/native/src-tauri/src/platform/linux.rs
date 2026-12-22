use tauri::menu::Menu;
use tauri::{App, Result, Runtime, WebviewWindow};

use super::desktop_common;

pub fn configure_webview<R: Runtime>(_window: &WebviewWindow<R>) {
    // Future Linux release hook: WebKitGTK settings (e.g.
    // set_enable_back_forward_navigation_gestures) live here.
}

pub fn build_menu<R: Runtime>(app: &App<R>) -> Result<Menu<R>> {
    desktop_common::build_desktop_menu(app)
}
