mod commands;
mod db;
mod error;
mod foobar;
mod models;
mod pipe;
mod protocol;
mod rpc;
mod session;
mod settings;
mod state;
mod window_chrome;

use state::AppState;
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Manager,
};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    if let Err(error) = state::initialize_process_logging() {
        eprintln!("Foobaka logging initialization failed: {error}");
    }
    let builder = tauri::Builder::default()
        // Single-instance must be initialized before other plugins.
        .plugin(tauri_plugin_single_instance::init(
            |app, _arguments, _cwd| {
                reveal_main_window(app);
            },
        ))
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let state = AppState::initialize(app.handle())?;
            pipe::spawn(
                app.handle().clone(),
                state.session.clone(),
                state.pipe.bridge.clone(),
                state.player.clone(),
                state.database.clone(),
                state.rpc.clone(),
                state.pipe.shutdown.clone(),
            );
            if let Err(error) = foobar::request_background_host(&state.settings.read()) {
                tracing::warn!(%error, "foobar2000 was not auto-started; waiting for manual configuration");
            }
            app.manage(state);
            setup_tray(app)?;
            if let Some(window) = app.get_webview_window("main") {
                window_chrome::install(&window)?;
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_app_bootstrap,
            commands::get_bridge_status,
            commands::discover_foobar,
            commands::configure_foobar_path,
            commands::show_native_ui,
            commands::hide_native_ui,
            commands::install_bridge_component,
            commands::player_command,
            commands::list_library,
            commands::search_library,
            commands::list_playlists,
            commands::list_queue,
            commands::get_lyrics,
        ]);

    let app = builder
        .build(tauri::generate_context!())
        .expect("error while building Foobaka Next");
    app.run(|app_handle, event| {
        if matches!(event, tauri::RunEvent::Exit) {
            app_handle.state::<AppState>().cleanup();
        }
    });
}

fn setup_tray(app: &tauri::App) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "show", "Show Foobaka Next", true, None::<&str>)?;
    let hide = MenuItem::with_id(app, "hide", "Hide Foobaka Next", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &hide, &quit])?;
    let mut builder = TrayIconBuilder::new()
        .tooltip("Foobaka Next")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "show" => reveal_main_window(app),
            "hide" => {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.hide();
                }
            }
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                reveal_main_window(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app)?;
    Ok(())
}

fn reveal_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}
