// Returns the web view's idle memory to the system.
//
// WebKit keeps garbage, freed malloc pages and compiled code in the WebContent process until the
// system reports memory pressure, so an idle window sat at ~260 MB where ~180 MB is live. The
// shell asks WebKit to run its suspension cleanup (full GC, code jettison, cache purge, malloc
// scavenge) and resumes the process right away: once the UI has settled after start, and when the
// window has been in the background for a while. The page keeps its state and keeps running.
//
// The calls are WebKit SPI (`_processWillSuspendImminentlyForTesting` /
// `_processDidResumeForTesting`); each is checked with respondsToSelector first, so a WebKit
// without them makes this a no-op.

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use tauri::{AppHandle, Manager, Runtime, WebviewWindow};

/// Delay after the UI reports ready, so start-up garbage is collected once the page settles.
const AFTER_READY: Duration = Duration::from_secs(10);
/// How long the window stays unfocused before its memory is released.
const AFTER_BLUR: Duration = Duration::from_secs(30);

/// Bumped on every focus change, so a pending release for an older blur is dropped.
static FOCUS_EPOCH: AtomicU64 = AtomicU64::new(0);

pub fn release_after_ready<R: Runtime>(app: &AppHandle<R>) {
    schedule(app, AFTER_READY, None);
}

pub fn on_focus_changed<R: Runtime>(app: &AppHandle<R>, focused: bool) {
    let epoch = FOCUS_EPOCH.fetch_add(1, Ordering::SeqCst) + 1;
    if !focused {
        schedule(app, AFTER_BLUR, Some(epoch));
    }
}

fn schedule<R: Runtime>(app: &AppHandle<R>, delay: Duration, epoch: Option<u64>) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(delay).await;
        if epoch.is_some_and(|e| e != FOCUS_EPOCH.load(Ordering::SeqCst)) {
            return;
        }
        if let Some(window) = app.get_webview_window("main") {
            release(&window);
        }
    });
}

#[cfg(target_os = "macos")]
extern "C" {
    /// libmalloc: returns free pages of every zone to the system (`zone` null, `goal` 0 = all).
    fn malloc_zone_pressure_relief(zone: *mut std::ffi::c_void, goal: usize) -> usize;
}

#[cfg(target_os = "macos")]
fn release<R: Runtime>(window: &WebviewWindow<R>) {
    // The shell's own heap: serving the embedded web assets decompresses them, and malloc keeps
    // the freed pages.
    unsafe { malloc_zone_pressure_relief(std::ptr::null_mut(), 0) };
    let _ = window.with_webview(|webview| unsafe {
        use objc2::runtime::{AnyObject, Bool, Sel};
        use objc2::{msg_send, sel};
        let view = webview.inner() as *mut AnyObject;
        if view.is_null() {
            return;
        }
        let responds = |selector: Sel| -> bool {
            let yes: Bool = msg_send![view, respondsToSelector: selector];
            yes.as_bool()
        };
        let suspend = sel!(_processWillSuspendImminentlyForTesting);
        let resume = sel!(_processDidResumeForTesting);
        if responds(suspend) && responds(resume) {
            let _: () = msg_send![view, _processWillSuspendImminentlyForTesting];
            let _: () = msg_send![view, _processDidResumeForTesting];
            eprintln!("OPENSEEK_GUI_MARK name=webview-memory-released ms={}", crate::elapsed_ms());
        }
    });
}

#[cfg(not(target_os = "macos"))]
fn release<R: Runtime>(_window: &WebviewWindow<R>) {}
