use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use std::str::FromStr;
use std::sync::Mutex;
use tauri::menu::{MenuBuilder, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::webview::NewWindowResponse;
use tauri::{AppHandle, Manager, RunEvent, Url, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};
use tauri_plugin_opener::OpenerExt;

const MAIN_WINDOW_LABEL: &str = "main";
const CONFIG_FILE_NAME: &str = "config.json";

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DesktopConfig {
    server_url: Option<String>,
    toggle_shortcut: Option<String>,
    journal_shortcut: Option<String>,
}

struct AppState {
    config: Mutex<DesktopConfig>,
}

fn config_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("Failed to resolve config directory: {e}"))?;
    fs::create_dir_all(&dir).map_err(|e| format!("Failed to create config directory: {e}"))?;
    Ok(dir.join(CONFIG_FILE_NAME))
}

fn load_config(app: &AppHandle) -> DesktopConfig {
    let Ok(path) = config_path(app) else {
        return DesktopConfig::default();
    };
    let Ok(raw) = fs::read_to_string(path) else {
        return DesktopConfig::default();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

fn save_config(app: &AppHandle, cfg: &DesktopConfig) -> Result<(), String> {
    let path = config_path(app)?;
    let raw = serde_json::to_string_pretty(cfg)
        .map_err(|e| format!("Failed to serialize config: {e}"))?;
    fs::write(path, raw).map_err(|e| format!("Failed to write config: {e}"))
}

fn normalize_server_url(raw: &str) -> Result<Url, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Please enter a server URL.".into());
    }
    let parsed = Url::parse(trimmed)
        .map_err(|_| "Invalid URL. Include http:// or https://".to_string())?;
    match parsed.scheme() {
        "http" | "https" => {}
        _ => return Err("Server URL must start with http:// or https://".into()),
    }
    if parsed.host_str().is_none() {
        return Err("Server URL must include a host.".into());
    }
    Ok(parsed)
}

fn clean_shortcut(raw: Option<String>) -> Option<String> {
    raw.map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

fn same_origin(a: &Url, b: &Url) -> bool {
    a.scheme() == b.scheme()
        && a.host_str() == b.host_str()
        && a.port_or_known_default() == b.port_or_known_default()
}

fn show_and_focus_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn toggle_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        let visible = window.is_visible().unwrap_or(false);
        let focused = window.is_focused().unwrap_or(false);
        if visible && focused {
            let _ = window.hide();
        } else {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
        }
    }
}

fn open_today_journal(app: &AppHandle) {
    show_and_focus_main(app);
    if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        let js = if cfg!(target_os = "macos") {
            "window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', code: 'KeyJ', metaKey: true, bubbles: true, cancelable: true }));"
        } else {
            "window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', code: 'KeyJ', ctrlKey: true, bubbles: true, cancelable: true }));"
        };
        let _ = window.eval(js);
    }
}

fn open_settings_page(app: &AppHandle) {
    show_and_focus_main(app);
    if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        let setup_url = if cfg!(target_os = "windows") {
            "http://tauri.localhost/index.html"
        } else {
            "tauri://localhost/index.html"
        };
        if let Ok(url) = Url::parse(setup_url) {
            let _ = window.navigate(url);
        }
    }
}

fn reload_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        let _ = window.eval("window.location.reload();");
    }
}

fn apply_shortcuts(app: &AppHandle, cfg: &DesktopConfig) -> Result<(), String> {
    let toggle_parsed = match cfg.toggle_shortcut.as_deref() {
        Some(raw) if !raw.trim().is_empty() => Some(
            Shortcut::from_str(raw.trim())
                .map_err(|_| format!("Invalid Show/Hide shortcut: {raw}"))?,
        ),
        _ => None,
    };
    let journal_parsed = match cfg.journal_shortcut.as_deref() {
        Some(raw) if !raw.trim().is_empty() => Some(
            Shortcut::from_str(raw.trim())
                .map_err(|_| format!("Invalid Today's Journal shortcut: {raw}"))?,
        ),
        _ => None,
    };

    if let (Some(a), Some(b)) = (toggle_parsed, journal_parsed) {
        if a == b {
            return Err("Show/Hide and Today's Journal cannot use the same shortcut.".into());
        }
    }

    let gs = app.global_shortcut();
    let _ = gs.unregister_all();

    if let Some(shortcut) = toggle_parsed {
        gs.on_shortcut(shortcut, |app, _shortcut, event| {
            if event.state() == ShortcutState::Pressed {
                toggle_main_window(app);
            }
        })
        .map_err(|e| format!("Failed to register Show/Hide shortcut: {e}"))?;
    }

    if let Some(shortcut) = journal_parsed {
        gs.on_shortcut(shortcut, |app, _shortcut, event| {
            if event.state() == ShortcutState::Pressed {
                open_today_journal(app);
            }
        })
        .map_err(|e| format!("Failed to register Today's Journal shortcut: {e}"))?;
    }

    Ok(())
}

#[tauri::command]
fn get_settings(state: tauri::State<'_, AppState>) -> DesktopConfig {
    state
        .config
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default()
}

#[tauri::command]
fn save_settings(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    server_url: String,
    toggle_shortcut: Option<String>,
    journal_shortcut: Option<String>,
) -> Result<(), String> {
    let parsed_url = normalize_server_url(&server_url)?;
    let next_cfg = DesktopConfig {
        server_url: Some(parsed_url.to_string()),
        toggle_shortcut: clean_shortcut(toggle_shortcut),
        journal_shortcut: clean_shortcut(journal_shortcut),
    };

    apply_shortcuts(&app, &next_cfg)?;
    save_config(&app, &next_cfg)?;

    if let Ok(mut guard) = state.config.lock() {
        *guard = next_cfg;
    }

    if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        window
            .navigate(parsed_url)
            .map_err(|e| format!("Failed to open server URL: {e}"))?;
    }
    Ok(())
}

#[tauri::command]
fn open_saved_server(app: AppHandle, state: tauri::State<'_, AppState>) -> Result<(), String> {
    let saved = state
        .config
        .lock()
        .ok()
        .and_then(|g| g.server_url.clone())
        .ok_or_else(|| "No saved server URL.".to_string())?;
    let parsed = normalize_server_url(&saved)?;
    if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        window
            .navigate(parsed)
            .map_err(|e| format!("Failed to open server URL: {e}"))?;
    }
    Ok(())
}

fn build_app_menu(app: &AppHandle) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    let settings = MenuItemBuilder::with_id("open_settings", "Settings & Server…")
        .accelerator("CmdOrCtrl+,")
        .build(app)?;
    let open_journal = MenuItemBuilder::with_id("open_journal", "Today's Journal").build(app)?;
    let reload = MenuItemBuilder::with_id("reload", "Reload")
        .accelerator("CmdOrCtrl+R")
        .build(app)?;

    let app_submenu = SubmenuBuilder::new(app, "Orbia")
        .about(None)
        .separator()
        .item(&settings)
        .item(&open_journal)
        .separator()
        .services()
        .separator()
        .hide()
        .hide_others()
        .show_all()
        .separator()
        .quit()
        .build()?;

    let edit_submenu = SubmenuBuilder::new(app, "Edit")
        .undo()
        .redo()
        .separator()
        .cut()
        .copy()
        .paste()
        .select_all()
        .build()?;

    let view_submenu = SubmenuBuilder::new(app, "View")
        .item(&reload)
        .separator()
        .fullscreen()
        .build()?;

    let window_submenu = SubmenuBuilder::new(app, "Window")
        .minimize()
        .close_window()
        .build()?;

    MenuBuilder::new(app)
        .item(&app_submenu)
        .item(&edit_submenu)
        .item(&view_submenu)
        .item(&window_submenu)
        .build()
}

fn setup_tray(app: &AppHandle) -> tauri::Result<()> {
    let toggle = MenuItemBuilder::with_id("tray_toggle", "Show / Hide Orbia").build(app)?;
    let journal = MenuItemBuilder::with_id("tray_journal", "Today's Journal").build(app)?;
    let settings = MenuItemBuilder::with_id("tray_settings", "Settings & Server…").build(app)?;
    let reload = MenuItemBuilder::with_id("tray_reload", "Reload").build(app)?;
    let quit = MenuItemBuilder::with_id("tray_quit", "Quit Orbia").build(app)?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let sep2 = PredefinedMenuItem::separator(app)?;

    let menu = MenuBuilder::new(app)
        .items(&[&toggle, &journal, &sep1, &settings, &reload, &sep2, &quit])
        .build()?;

    let mut builder = TrayIconBuilder::with_id("orbia-tray")
        .menu(&menu)
        .tooltip("Orbia")
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "tray_toggle" => toggle_main_window(app),
            "tray_journal" => open_today_journal(app),
            "tray_settings" => open_settings_page(app),
            "tray_reload" => reload_main(app),
            "tray_quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                toggle_main_window(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }

    builder.build(app)?;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .invoke_handler(tauri::generate_handler![
            get_settings,
            save_settings,
            open_saved_server
        ])
        .setup(|app| {
            let handle = app.handle();
            let cfg = load_config(handle);
            let initial_url = cfg
                .server_url
                .as_deref()
                .and_then(|s| normalize_server_url(s).ok());

            // Global shortcuts are disabled by default and only registered when configured by the user.
            let _ = apply_shortcuts(handle, &cfg);

            app.manage(AppState {
                config: Mutex::new(cfg),
            });

            let webview_url = match initial_url {
                Some(url) => WebviewUrl::External(url),
                None => WebviewUrl::App("index.html".into()),
            };

            let app_for_new_win = handle.clone();
            let _window = WebviewWindowBuilder::new(app, MAIN_WINDOW_LABEL, webview_url)
                .title("Orbia")
                .inner_size(1280.0, 860.0)
                .min_inner_size(800.0, 600.0)
                .center()
                .disable_drag_drop_handler()
                .on_new_window(move |url, _features| {
                    let is_http = matches!(url.scheme(), "http" | "https");
                    if is_http {
                        let current_server = app_for_new_win
                            .state::<AppState>()
                            .config
                            .lock()
                            .ok()
                            .and_then(|g| g.server_url.clone())
                            .and_then(|s| Url::parse(&s).ok());
                        let is_same = current_server
                            .as_ref()
                            .map(|server| same_origin(server, &url))
                            .unwrap_or(false);
                        if !is_same {
                            let _ = app_for_new_win.opener().open_url(url.as_str(), None::<&str>);
                            return NewWindowResponse::Deny;
                        }
                    }
                    NewWindowResponse::Allow
                })
                .build()?;

            if let Ok(menu) = build_app_menu(handle) {
                let _ = app.set_menu(menu);
            }
            app.on_menu_event(|app, event| match event.id().as_ref() {
                "open_settings" => open_settings_page(app),
                "open_journal" => open_today_journal(app),
                "reload" => reload_main(app),
                _ => {}
            });

            let _ = setup_tray(handle);

            Ok(())
        })
        .on_window_event(|window, event| {
            #[cfg(target_os = "macos")]
            if window.label() == MAIN_WINDOW_LABEL {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building Orbia Desktop");

    app.run(|app_handle, event| {
        #[cfg(target_os = "macos")]
        if let RunEvent::Reopen { .. } = event {
            show_and_focus_main(app_handle);
        }
    });
}
