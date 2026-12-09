// OpenSeek GUI desktop shell (Tauri v2).
//
// The shell owns one sidecar: `openseek-gui-server` (bun --compile of packages/gui-server).
// Startup: pick a free loopback port, spawn the sidecar (packages/gui-server/src/rpc/dev.ts)
// with `--port <n>`, and inject `{ httpBaseUrl, wsBaseUrl }` into the web view as
// `window.__OPENSEEK_LOCAL_ENVIRONMENT__`. The server refuses origins other than its own and the
// Tauri webview's (rpc/originGuard.ts). The window opens immediately; the web app's own
// connection retry covers the server's start, and `gui_connection` still reports readiness.
//
// Supervision (modelled on t1code's serverSupervisor): the sidecar is restarted when it exits;
// after 3 consecutive failed starts the window shows an error page. On exit the shell sends
// SIGTERM and gives the server 2 s to shut down before killing it.

mod memory;
mod menu;
mod native;
mod supervisor;

use std::time::Instant;

use tauri::{Manager, RunEvent, WebviewUrl, WebviewWindowBuilder, WindowEvent};

use supervisor::{Connection, Supervisor};

/// Process start, for perf marks (`OPENSEEK_GUI_MARK name=<n> ms=<t>` on stderr).
static START: std::sync::OnceLock<Instant> = std::sync::OnceLock::new();

fn elapsed_ms() -> u128 {
    START.get().map(|s| s.elapsed().as_millis()).unwrap_or(0)
}

/// Resolves once the sidecar is healthy; errors once supervision has given up.
#[tauri::command]
async fn gui_connection(state: tauri::State<'_, Supervisor>) -> Result<Connection, String> {
    state.wait_ready().await
}

/// Perf hook for scripts/gui-perf.ts: the web view reports milestones (e.g. `composer-ready`).
#[tauri::command]
fn gui_perf_mark(app: tauri::AppHandle, name: String) {
    if name == "ui-ready" {
        memory::release_after_ready(&app);
    }
    let safe: String = name.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').take(40).collect();
    eprintln!("OPENSEEK_GUI_MARK name={safe} ms={}", elapsed_ms());
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    START.get_or_init(Instant::now);
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .manage(menu::ZoomState::default())
        .menu(|handle| menu::build(handle))
        .on_menu_event(|handle, event| menu::on_event(handle, event))
        .invoke_handler(tauri::generate_handler![
            gui_connection,
            gui_perf_mark,
            native::gui_pick_directory,
            native::gui_pick_files,
            native::gui_show_notification,
            native::gui_open_url
        ])
        .setup(|app| {
            let supervisor = Supervisor::new().map_err(|e| format!("supervisor: {e}"))?;
            app.manage(supervisor.clone());
            let (http_base, ws_base) = supervisor.base_urls();
            // The web app finds its environment through window.desktopBridge
            // .getLocalEnvironmentBootstraps(), which reads this before any page script runs.
            let bootstrap = serde_json::json!({ "httpBaseUrl": http_base, "wsBaseUrl": ws_base });
            WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .initialization_script(&format!(
                    "Object.defineProperty(window, '__OPENSEEK_LOCAL_ENVIRONMENT__', {{ value: Object.freeze({bootstrap}) }});"
                ))
                .title("OpenSeek")
                .inner_size(1280.0, 820.0)
                .min_inner_size(720.0, 480.0)
                .build()?;
            eprintln!("OPENSEEK_GUI_MARK name=window-created ms={}", elapsed_ms());
            supervisor.start(app.handle().clone());
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building OpenSeek GUI");

    app.run(|handle, event| match event {
        RunEvent::Exit => {
            if let Some(sup) = handle.try_state::<Supervisor>() {
                sup.shutdown();
            }
        }
        RunEvent::WindowEvent { event: WindowEvent::Focused(focused), .. } => {
            memory::on_focus_changed(handle, focused);
        }
        _ => {}
    });
}
