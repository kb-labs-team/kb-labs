use objc2::msg_send;
use objc2::runtime::AnyObject;
use tauri::menu::Menu;
use tauri::{App, Result, Runtime, WebviewWindow};

pub fn configure_webview<R: Runtime>(window: &WebviewWindow<R>) {
    let _ = window.with_webview(|wv| {
        let webview_ptr = wv.inner() as *mut AnyObject;
        if webview_ptr.is_null() {
            return;
        }
        // Enable native iOS edge-swipe Back/Forward navigation gestures in WKWebView.
        unsafe {
            let _: () = msg_send![webview_ptr, setAllowsBackForwardNavigationGestures: true];
        }
    });
}

pub fn build_menu<R: Runtime>(_app: &App<R>) -> Result<Option<Menu<R>>> {
    Ok(None)
}
