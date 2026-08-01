mod artwork;
mod backend;
mod commands;
mod db;
mod error;
mod foobar;
mod lyrics;
mod migration;
mod models;
mod pipe;
mod protocol;
mod rpc;
mod scanner;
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
        .register_uri_scheme_protocol("foobaka-art", |_context, request| {
            artwork::protocol_response(&request)
        });
    // The isolated live harness runs beside the installed app. The bypass is
    // compiled into debug builds only; release builds always stay single-instance.
    let builder = if cfg!(debug_assertions)
        && std::env::var_os("FOOBAKA_TEST_ISOLATED").as_deref() == Some("1".as_ref())
    {
        builder
    } else {
        // Single-instance must be initialized before other plugins.
        builder.plugin(tauri_plugin_single_instance::init(
            |app, _arguments, _cwd| {
                reveal_main_window(app);
            },
        ))
    };
    let builder = builder
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .plugin(tauri_plugin_opener::init())
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .setup(|app| {
            let state = AppState::initialize(app.handle())?;
            pipe::spawn(
                app.handle().clone(),
                state.session.clone(),
                state.pipe.bridge.clone(),
                state.player.clone(),
                state.database.clone(),
                state.queue_mutation.clone(),
                state.rpc.clone(),
                state.backend.clone(),
                state.pipe.shutdown.clone(),
            );
            if let Err(error) = state.backend.start(app.handle(), &state.session) {
                tracing::info!(%error, "managed backend is not ready; setup UI will remain available");
            }
            if let Err(error) = state.scanner.refresh_watchers() {
                tracing::warn!(%error, "media folder monitoring could not be initialized");
            }
            scanner::schedule_reconcile(state.scanner.clone());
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
            commands::backend_get_status,
            commands::backend_install,
            commands::backend_restart,
            commands::backend_open_settings,
            commands::audio_get_spectrum,
            commands::audio_get_settings,
            commands::audio_apply_settings,
            commands::audio_open_preferences,
            commands::audio_open_native_preferences,
            commands::backend_repair,
            commands::discover_foobar,
            commands::configure_foobar_path,
            commands::show_native_ui,
            commands::hide_native_ui,
            commands::install_bridge_component,
            commands::player_command,
            commands::list_library,
            commands::library_get_summary,
            commands::library_list_tracks,
            commands::library_list_collection_tracks,
            commands::library_list_albums,
            commands::library_list_artists,
            commands::library_locate_track,
            commands::library_set_favorite,
            commands::search_library,
            commands::list_playlists,
            commands::playlist_get_items,
            commands::playlist_create,
            commands::playlist_rename,
            commands::playlist_delete,
            commands::playlist_add_tracks,
            commands::playlist_add_source,
            commands::playlist_remove_items,
            commands::list_queue,
            commands::queue_get_page,
            commands::queue_clear,
            commands::queue_remove,
            commands::queue_move,
            commands::queue_add_context,
            commands::queue_play_index,
            commands::queue_set_autoplay,
            commands::queue_maybe_extend,
            commands::player_play_context,
            commands::player_set_playback_order,
            commands::get_lyrics,
            commands::get_artwork,
            commands::library_list_roots,
            commands::library_add_root,
            commands::library_remove_root,
            commands::library_rescan,
            commands::migration_inspect_foobar,
            commands::migration_start,
            commands::migration_get_status,
            commands::migration_cancel,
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
    let builder = TrayIconBuilder::new()
        .icon(tauri::include_image!("./icons/tray-icon-28.png"))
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
