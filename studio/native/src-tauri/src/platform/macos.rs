use objc2::msg_send;
use objc2::runtime::AnyObject;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{App, Result, Runtime, WebviewWindow};

pub fn configure_webview<R: Runtime>(window: &WebviewWindow<R>) {
    let _ = window.with_webview(|wv| {
        let webview_ptr = wv.inner() as *mut AnyObject;
        if webview_ptr.is_null() {
            return;
        }
        // Enable native macOS two-finger trackpad Back/Forward swipe gestures in WKWebView.
        unsafe {
            let _: () = msg_send![webview_ptr, setAllowsBackForwardNavigationGestures: true];
        }
    });
}

pub fn build_menu<R: Runtime>(app: &App<R>) -> Result<Menu<R>> {
    let app_menu = Submenu::with_items(
        app,
        "KB Labs Studio",
        true,
        &[
            &MenuItem::with_id(app, "open-settings", "Settings…", true, Some("CmdOrCtrl+,"))?,
            &MenuItem::with_id(
                app,
                "switch-server",
                "Switch Server…",
                true,
                Some("CmdOrCtrl+Shift+S"),
            )?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::hide(app, None)?,
            &PredefinedMenuItem::hide_others(app, None)?,
            &PredefinedMenuItem::show_all(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::quit(app, Some("Quit KB Labs Studio"))?,
        ],
    )?;

    let edit_menu = Submenu::with_items(
        app,
        "Edit",
        true,
        &[
            &PredefinedMenuItem::undo(app, None)?,
            &PredefinedMenuItem::redo(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::cut(app, None)?,
            &PredefinedMenuItem::copy(app, None)?,
            &PredefinedMenuItem::paste(app, None)?,
            &PredefinedMenuItem::select_all(app, None)?,
        ],
    )?;

    let view_menu = Submenu::with_items(
        app,
        "View",
        true,
        &[
            &MenuItem::with_id(
                app,
                "toggle-sidebar",
                "Toggle Sidebar",
                true,
                Some("CmdOrCtrl+\\"),
            )?,
            &MenuItem::with_id(app, "reload", "Reload", true, Some("CmdOrCtrl+R"))?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "zoom-reset", "Actual Size", true, Some("CmdOrCtrl+0"))?,
            &MenuItem::with_id(app, "zoom-in", "Zoom In", true, Some("CmdOrCtrl+="))?,
            &MenuItem::with_id(app, "zoom-out", "Zoom Out", true, Some("CmdOrCtrl+-"))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::fullscreen(app, None)?,
        ],
    )?;

    let history_menu = Submenu::with_items(
        app,
        "History",
        true,
        &[
            &MenuItem::with_id(app, "nav-back", "Back", true, Some("CmdOrCtrl+["))?,
            &MenuItem::with_id(app, "nav-forward", "Forward", true, Some("CmdOrCtrl+]"))?,
        ],
    )?;

    let window_menu = Submenu::with_items(
        app,
        "Window",
        true,
        &[
            &PredefinedMenuItem::minimize(app, None)?,
            &PredefinedMenuItem::maximize(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::close_window(app, None)?,
        ],
    )?;

    Menu::with_items(
        app,
        &[&app_menu, &edit_menu, &view_menu, &history_menu, &window_menu],
    )
}
