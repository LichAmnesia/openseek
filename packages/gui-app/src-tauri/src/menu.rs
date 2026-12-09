// Native application menu (F07), after upstream's DesktopApplicationMenu.
//
// Items that belong to the web app (Settings…, Paste as Text) reach it as menu actions: the
// shell emits `openseek-menu-action` with the action name, and the web bridge's onMenuAction
// hands it to the same handlers upstream's Electron menu feeds. Window chrome (reload, zoom,
// full screen, minimize) is handled here. "Check for Updates…" is left out until the app is
// signed and has an update feed.

use std::sync::Mutex;

use tauri::menu::{Menu, MenuBuilder, MenuEvent, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder};
use tauri::{AppHandle, Emitter, Manager, Runtime};

pub const MENU_ACTION_EVENT: &str = "openseek-menu-action";

const ZOOM_STEP: f64 = 0.1;
const ZOOM_MIN: f64 = 0.5;
const ZOOM_MAX: f64 = 3.0;

/// Current page zoom of the main window.
pub struct ZoomState(pub Mutex<f64>);

impl Default for ZoomState {
    fn default() -> Self {
        Self(Mutex::new(1.0))
    }
}

/// The next zoom factor for a menu zoom command, clamped and rounded to one decimal.
pub fn next_zoom(current: f64, command: &str) -> f64 {
    let raw = match command {
        "zoom-in" => current + ZOOM_STEP,
        "zoom-out" => current - ZOOM_STEP,
        _ => 1.0,
    };
    (raw.clamp(ZOOM_MIN, ZOOM_MAX) * 10.0).round() / 10.0
}

pub fn build<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Menu<R>> {
    let settings = MenuItemBuilder::with_id("open-settings", "Settings…")
        .accelerator("CmdOrCtrl+,")
        .build(app)?;
    let paste_as_text = MenuItemBuilder::with_id("paste-as-text", "Paste as Text")
        .accelerator("CmdOrCtrl+Shift+V")
        .build(app)?;
    let reload = MenuItemBuilder::with_id("reload", "Reload").accelerator("CmdOrCtrl+R").build(app)?;
    let actual = MenuItemBuilder::with_id("zoom-reset", "Actual Size").accelerator("CmdOrCtrl+0").build(app)?;
    let zoom_in = MenuItemBuilder::with_id("zoom-in", "Zoom In").accelerator("CmdOrCtrl+=").build(app)?;
    let zoom_out = MenuItemBuilder::with_id("zoom-out", "Zoom Out").accelerator("CmdOrCtrl+-").build(app)?;

    let mut menu = MenuBuilder::new(app);
    #[cfg(target_os = "macos")]
    {
        let app_menu = SubmenuBuilder::new(app, "OpenSeek")
            .item(&PredefinedMenuItem::about(app, Some("About OpenSeek"), None)?)
            .separator()
            .item(&settings)
            .separator()
            .item(&PredefinedMenuItem::services(app, None)?)
            .separator()
            .item(&PredefinedMenuItem::hide(app, Some("Hide OpenSeek"))?)
            .item(&PredefinedMenuItem::hide_others(app, None)?)
            .item(&PredefinedMenuItem::show_all(app, None)?)
            .separator()
            .item(&PredefinedMenuItem::quit(app, Some("Quit OpenSeek"))?)
            .build()?;
        menu = menu.item(&app_menu);
    }
    let file = {
        let builder = SubmenuBuilder::new(app, "File");
        #[cfg(not(target_os = "macos"))]
        let builder = builder.item(&settings).separator();
        builder.item(&PredefinedMenuItem::close_window(app, None)?).build()?
    };
    let edit = SubmenuBuilder::new(app, "Edit")
        .item(&PredefinedMenuItem::undo(app, None)?)
        .item(&PredefinedMenuItem::redo(app, None)?)
        .separator()
        .item(&PredefinedMenuItem::cut(app, None)?)
        .item(&PredefinedMenuItem::copy(app, None)?)
        .item(&PredefinedMenuItem::paste(app, None)?)
        .item(&paste_as_text)
        .separator()
        .item(&PredefinedMenuItem::select_all(app, None)?)
        .build()?;
    let view = SubmenuBuilder::new(app, "View")
        .item(&reload)
        .separator()
        .item(&actual)
        .item(&zoom_in)
        .item(&zoom_out)
        .separator()
        .item(&PredefinedMenuItem::fullscreen(app, None)?)
        .build()?;
    let window = SubmenuBuilder::new(app, "Window")
        .item(&PredefinedMenuItem::minimize(app, None)?)
        .item(&PredefinedMenuItem::maximize(app, Some("Zoom"))?)
        .build()?;
    menu.item(&file).item(&edit).item(&view).item(&window).build()
}

pub fn on_event<R: Runtime>(app: &AppHandle<R>, event: MenuEvent) {
    let id = event.id().as_ref();
    match id {
        "open-settings" | "paste-as-text" => {
            let _ = app.emit(MENU_ACTION_EVENT, id);
        }
        "reload" => {
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.eval("window.location.reload()");
            }
        }
        "zoom-in" | "zoom-out" | "zoom-reset" => {
            let Some(win) = app.get_webview_window("main") else { return };
            let state = app.state::<ZoomState>();
            let mut zoom = state.0.lock().unwrap();
            *zoom = next_zoom(*zoom, id);
            let _ = win.set_zoom(*zoom);
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::next_zoom;

    #[test]
    fn zoom_steps_clamp_and_reset() {
        assert_eq!(next_zoom(1.0, "zoom-in"), 1.1);
        assert_eq!(next_zoom(1.1, "zoom-out"), 1.0);
        assert_eq!(next_zoom(3.0, "zoom-in"), 3.0);
        assert_eq!(next_zoom(0.5, "zoom-out"), 0.5);
        assert_eq!(next_zoom(2.3, "zoom-reset"), 1.0);
    }
}
