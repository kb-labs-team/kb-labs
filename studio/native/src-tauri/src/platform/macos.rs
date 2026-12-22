use objc2::msg_send;
use objc2::runtime::AnyObject;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{AppHandle, Manager, Result, Runtime, WebviewWindow};

struct MenuLabels {
    settings: &'static str,
    switch_server: &'static str,
    quit: &'static str,
    edit: &'static str,
    view: &'static str,
    toggle_sidebar: &'static str,
    reload: &'static str,
    zoom_reset: &'static str,
    zoom_in: &'static str,
    zoom_out: &'static str,
    history: &'static str,
    back: &'static str,
    forward: &'static str,
    window: &'static str,
}

fn menu_labels(locale: &str) -> MenuLabels {
    match locale {
        "ru" => MenuLabels {
            settings: "Настройки…",
            switch_server: "Сменить сервер…",
            quit: "Выйти из KB Labs Studio",
            edit: "Правка",
            view: "Вид",
            toggle_sidebar: "Боковая панель",
            reload: "Перезагрузить",
            zoom_reset: "Реальный размер",
            zoom_in: "Увеличить",
            zoom_out: "Уменьшить",
            history: "История",
            back: "Назад",
            forward: "Вперёд",
            window: "Окно",
        },
        _ => MenuLabels {
            settings: "Settings…",
            switch_server: "Switch Server…",
            quit: "Quit KB Labs Studio",
            edit: "Edit",
            view: "View",
            toggle_sidebar: "Toggle Sidebar",
            reload: "Reload",
            zoom_reset: "Actual Size",
            zoom_in: "Zoom In",
            zoom_out: "Zoom Out",
            history: "History",
            back: "Back",
            forward: "Forward",
            window: "Window",
        },
    }
}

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

pub fn build_menu<R: Runtime>(app: &impl Manager<R>) -> Result<Menu<R>> {
    build_menu_for_locale(app, "en")
}

pub fn build_menu_for_locale<R: Runtime>(app: &impl Manager<R>, locale: &str) -> Result<Menu<R>> {
    let labels = menu_labels(locale);
    let app_handle: &AppHandle<R> = app.app_handle();
    let app_menu = Submenu::with_items(
        app_handle,
        "KB Labs Studio",
        true,
        &[
            &MenuItem::with_id(app_handle, "open-settings", labels.settings, true, Some("CmdOrCtrl+,"))?,
            &MenuItem::with_id(
                app_handle,
                "switch-server",
                labels.switch_server,
                true,
                Some("CmdOrCtrl+Shift+S"),
            )?,
            &PredefinedMenuItem::separator(app_handle)?,
            &PredefinedMenuItem::hide(app_handle, None)?,
            &PredefinedMenuItem::hide_others(app_handle, None)?,
            &PredefinedMenuItem::show_all(app_handle, None)?,
            &PredefinedMenuItem::separator(app_handle)?,
            &PredefinedMenuItem::quit(app_handle, Some(labels.quit))?,
        ],
    )?;

    let edit_menu = Submenu::with_items(
        app_handle,
        labels.edit,
        true,
        &[
            &PredefinedMenuItem::undo(app_handle, None)?,
            &PredefinedMenuItem::redo(app_handle, None)?,
            &PredefinedMenuItem::separator(app_handle)?,
            &PredefinedMenuItem::cut(app_handle, None)?,
            &PredefinedMenuItem::copy(app_handle, None)?,
            &PredefinedMenuItem::paste(app_handle, None)?,
            &PredefinedMenuItem::select_all(app_handle, None)?,
        ],
    )?;

    let view_menu = Submenu::with_items(
        app_handle,
        labels.view,
        true,
        &[
            &MenuItem::with_id(
                app_handle,
                "toggle-sidebar",
                labels.toggle_sidebar,
                true,
                Some("CmdOrCtrl+\\"),
            )?,
            &MenuItem::with_id(app_handle, "reload", labels.reload, true, Some("CmdOrCtrl+R"))?,
            &PredefinedMenuItem::separator(app_handle)?,
            &MenuItem::with_id(app_handle, "zoom-reset", labels.zoom_reset, true, Some("CmdOrCtrl+0"))?,
            &MenuItem::with_id(app_handle, "zoom-in", labels.zoom_in, true, Some("CmdOrCtrl+="))?,
            &MenuItem::with_id(app_handle, "zoom-out", labels.zoom_out, true, Some("CmdOrCtrl+-"))?,
            &PredefinedMenuItem::separator(app_handle)?,
            &PredefinedMenuItem::fullscreen(app_handle, None)?,
        ],
    )?;

    let history_menu = Submenu::with_items(
        app_handle,
        labels.history,
        true,
        &[
            &MenuItem::with_id(app_handle, "nav-back", labels.back, true, Some("CmdOrCtrl+["))?,
            &MenuItem::with_id(app_handle, "nav-forward", labels.forward, true, Some("CmdOrCtrl+]"))?,
        ],
    )?;

    let window_menu = Submenu::with_items(
        app_handle,
        labels.window,
        true,
        &[
            &PredefinedMenuItem::minimize(app_handle, None)?,
            &PredefinedMenuItem::maximize(app_handle, None)?,
            &PredefinedMenuItem::separator(app_handle)?,
            &PredefinedMenuItem::close_window(app_handle, None)?,
        ],
    )?;

    Menu::with_items(
        app_handle,
        &[&app_menu, &edit_menu, &view_menu, &history_menu, &window_menu],
    )
}

#[cfg(test)]
mod tests {
    use super::menu_labels;

    // case: S-397.10
    #[test]
    fn menu_labels_returns_trusted_russian_and_english_tables_and_falls_back_to_english() {
        let en = menu_labels("en");
        let ru = menu_labels("ru");
        let fallback = menu_labels("de; drop table menus");

        assert_eq!(en.settings, "Settings…");
        assert_eq!(ru.settings, "Настройки…");
        assert_eq!(ru.switch_server, "Сменить сервер…");
        assert_eq!(ru.quit, "Выйти из KB Labs Studio");
        assert_eq!(ru.view, "Вид");
        assert_eq!(ru.window, "Окно");
        assert_ne!(en.settings, ru.settings);
        assert_eq!(fallback.settings, en.settings);
        assert_eq!(fallback.quit, en.quit);
    }
}
