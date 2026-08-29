mod artwork;
mod backend;
mod cache_admin;
mod commands;
mod db;
mod equalizer_presets;
mod error;
mod foobar;
#[cfg(unix)]
mod harness;
mod heartbeat;
mod ledger;
mod lyrics;
mod migration;
mod models;
mod pipe;
pub mod protocol;
mod rpc;
mod scanner;
mod session;
mod settings;
mod state;
mod tray;
mod window_chrome;

use state::AppState;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{Emitter, Manager};
/// Tracks whether the main webview is on the sleeping-tab path (controller
/// hidden + renderer suspended), so window events only toggle on transitions.
static MAIN_WEBVIEW_SUSPENDED: AtomicBool = AtomicBool::new(false);
/// Matches the governor's tiers in src/services/memoryGovernor.ts: elevated is
/// where the visible reclaim cadence starts clamping, critical is where the
/// frontend also drops its caches.
const ELEVATED_WEBVIEW_MB: f64 = 250.0;
const CRITICAL_WEBVIEW_MB: f64 = 320.0;

#[derive(Clone, serde::Serialize)]
struct MemoryUsage {
    webview_mb: f64,
    host_mb: f64,
    backend_mb: f64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum WindowMemoryMode {
    Visible,
    SoftMinimized,
    DeepParked,
}

fn window_memory_mode(is_visible: bool, is_minimized: bool) -> WindowMemoryMode {
    if !is_visible {
        WindowMemoryMode::DeepParked
    } else if is_minimized {
        WindowMemoryMode::SoftMinimized
    } else {
        WindowMemoryMode::Visible
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    if let Err(error) = state::initialize_process_logging() {
        eprintln!("Phoobarium logging initialization failed: {error}");
    }
    // Hard-cap WebView2's appetite before the loader reads its environment:
    // a single renderer process, a fixed GPU memory budget so the compositor
    // cache cannot balloon, no site isolation (this is a single-origin app),
    // and no HTTP disk cache (artwork is served no-store from our own cache).
    // PHOOBARIUM_WEBVIEW_ARGS overrides the set for live bisection/profiling.
    let webview_args = std::env::var("PHOOBARIUM_WEBVIEW_ARGS").unwrap_or_else(|_| {
        "--renderer-process-limit=1 --force-gpu-mem-available-mb=256 --disable-site-isolation-trials --disk-cache-size=1".to_string()
    });
    std::env::set_var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", webview_args);
    let builder = tauri::Builder::default()
        .register_uri_scheme_protocol("phoobarium-art", |_context, request| {
            artwork::protocol_response(&request)
        });
    // The isolated live harness runs beside the installed app. The bypass is
    // compiled into debug builds only; release builds always stay single-instance.
    let builder = if cfg!(debug_assertions)
        && std::env::var_os("PHOOBARIUM_TEST_ISOLATED").as_deref() == Some("1".as_ref())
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
        .plugin(
            // The tray popup computes its own geometry on every show; restoring
            // a persisted size would fight the content-hugging height.
            tauri_plugin_window_state::Builder::default()
                .with_denylist(&[tray::TRAY_POPUP_LABEL])
                .build(),
        )
        .plugin(tauri_plugin_opener::init())
        .on_window_event(|window, event| {
            // The tray popup is a transient panel: never parked, closed, or
            // memory-managed like the main window — it simply hides.
            if window.label() == tray::TRAY_POPUP_LABEL {
                match event {
                    tauri::WindowEvent::CloseRequested { api, .. } => {
                        api.prevent_close();
                        let _ = window.hide();
                    }
                    tauri::WindowEvent::Focused(false) => {
                        tray::note_popup_focus_lost();
                        let _ = window.hide();
                    }
                    _ => {}
                }
                return;
            }
            match event {
            tauri::WindowEvent::CloseRequested { api, .. } => {
                api.prevent_close();
                if let Some(webview_window) =
                    window.app_handle().get_webview_window(window.label())
                {
                    park_main_window(&webview_window);
                } else {
                    let _ = window.hide();
                }
            }
            tauri::WindowEvent::Resized(_) => {
                // Ordinary minimize is intentionally a soft background state:
                // Chromium may throttle the hidden document, but its renderer,
                // DOM and decoded visible surfaces stay resident so restore does
                // not resemble a full frontend reload. Only an explicitly hidden
                // tray window uses the sleeping-tab path below.
                let visible = window.is_visible().unwrap_or(true);
                let minimized = window.is_minimized().unwrap_or(false);
                if visible
                    && !minimized
                    && MAIN_WEBVIEW_SUSPENDED.swap(false, Ordering::SeqCst)
                {
                    if let Some(webview_window) =
                        window.app_handle().get_webview_window(window.label())
                    {
                        set_main_webview_sleep(&webview_window, false);
                    }
                }
            }
            tauri::WindowEvent::ThemeChanged(theme) => {
                if let Err(error) = apply_icon_theme(window.app_handle(), *theme) {
                    tracing::warn!(%error, ?theme, "application icons could not follow the system theme");
                }
            }
            _ => {}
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
                state.ledger.clone(),
                state.queue_mutation.clone(),
                state.rpc.clone(),
                state.backend.clone(),
                state.pipe.shutdown.clone(),
            );
            spawn_ledger_ticker(state.ledger.clone());
            if let Err(error) = state.backend.start(app.handle(), &state.session) {
                tracing::info!(%error, "managed backend is not ready; setup UI will remain available");
            }
            if state.database_writable {
                if let Err(error) = state.scanner.refresh_watchers() {
                    tracing::warn!(%error, "media folder monitoring could not be initialized");
                }
                scanner::schedule_reconcile(state.scanner.clone());
            } else {
                tracing::warn!(
                    database_health = ?state.database_health,
                    "library watchers and scanning are disabled while the database is degraded"
                );
            }
            app.manage(state);
            let theme = app
                .get_webview_window("main")
                .and_then(|window| window.theme().ok())
                .unwrap_or(tauri::Theme::Dark);
            if let Err(error) = tray::setup(app, theme) {
                tracing::warn!(%error, "system tray could not be initialized");
                #[cfg(windows)]
                {
                    return Err(error.into());
                }
            }
            apply_icon_theme(app.handle(), theme)?;
            if let Some(window) = app.get_webview_window("main") {
                window_chrome::install(&window)?;
            }
            spawn_memory_monitor(app.handle().clone());
            #[cfg(unix)]
            crate::harness::maybe_spawn(app.handle().clone());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_app_bootstrap,
            commands::get_bridge_status,
            commands::backend_get_status,
            commands::backend_get_diagnostics,
            commands::diagnostics_open_directory,
            commands::cache_get_status,
            commands::cache_clear_artwork,
            commands::cache_retry_missing,
            commands::equalizer_list_presets,
            commands::equalizer_import_foobaka_presets,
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
            commands::player_get_state,
            commands::list_library,
            commands::library_get_summary,
            commands::library_list_tracks,
            commands::library_list_collection_tracks,
            commands::library_list_albums,
            commands::library_list_artists,
            commands::library_locate_track,
            commands::library_set_favorite,
            commands::ledger_annotate,
            commands::playback_record_progress,
            commands::playback_list_resume,
            commands::playback_get_last_session,
            commands::playback_clear_resume,
            commands::playback_remove_resume,
            commands::playback_list_top_artists,
            commands::search_library,
            commands::list_playlists,
            commands::playlist_get_items,
            commands::playlist_create,
            commands::playlist_create_from_queue,
            commands::playlist_rename,
            commands::playlist_delete,
            commands::playlist_add_tracks,
            commands::playlist_add_source,
            commands::playlist_remove_items,
            commands::playlist_move_item,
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
            commands::library_add_root_path,
            commands::library_remove_root,
            commands::library_rescan,
            commands::migration_inspect_foobar,
            commands::migration_start,
            commands::migration_get_status,
            commands::migration_cancel,
            memory_reclaim,
            tray_popup_get_context,
            tray_popup_action,
        ]);

    let app = builder
        .build(tauri::generate_context!())
        .expect("error while building Phoobarium");
    app.run(|app_handle, event| {
        if matches!(event, tauri::RunEvent::Exit) {
            app_handle.state::<AppState>().cleanup();
        }
    });
}

fn window_icon_for_theme(theme: tauri::Theme) -> tauri::image::Image<'static> {
    if matches!(theme, tauri::Theme::Light) {
        tauri::include_image!("./icons/window-icon-light-256.png")
    } else {
        tauri::include_image!("./icons/128x128@2x.png")
    }
}

fn apply_icon_theme(app: &tauri::AppHandle, theme: tauri::Theme) -> tauri::Result<()> {
    if let Some(window) = app.get_webview_window("main") {
        window.set_icon(window_icon_for_theme(theme))?;
    }
    if let Some(tray) = app.tray_by_id(tray::TRAY_ICON_ID) {
        tray.set_icon(Some(tray::icon_for_theme(theme)))?;
    }
    Ok(())
}

#[cfg(windows)]
fn set_main_webview_sleep(window: &tauri::WebviewWindow, sleep: bool) {
    let _ = window.with_webview(move |webview| unsafe {
        use webview2_com::Microsoft::Web::WebView2::Win32::{
            ICoreWebView2_19, ICoreWebView2_3, ICoreWebView2TrySuspendCompletedHandler,
            COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
            COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
        };
        use windows::core::Interface;

        let controller = webview.controller();
        let Ok(core) = controller.CoreWebView2() else {
            return;
        };
        if sleep {
            // Hidden first: TrySuspend expects the webview to be invisible.
            let _ = controller.SetIsVisible(false);
            if let Ok(core19) = core.cast::<ICoreWebView2_19>() {
                let _ = core19
                    .SetMemoryUsageTargetLevel(COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW);
            }
            match core.cast::<ICoreWebView2_3>() {
                Ok(core3) => {
                    // No completion handler: the best-effort suspend result is
                    // observable from the next memory sample anyway.
                    if let Err(error) =
                        core3.TrySuspend(None::<&ICoreWebView2TrySuspendCompletedHandler>)
                    {
                        tracing::warn!(%error, "WebView2 TrySuspend failed; staying on the hidden-page path");
                    }
                }
                Err(error) => {
                    tracing::warn!(%error, "WebView2 ICoreWebView2_3 unavailable; cannot suspend");
                }
            }
        } else {
            if let Ok(core3) = core.cast::<ICoreWebView2_3>() {
                let _ = core3.Resume();
            }
            if let Ok(core19) = core.cast::<ICoreWebView2_19>() {
                let _ = core19
                    .SetMemoryUsageTargetLevel(COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL);
            }
            let _ = controller.SetIsVisible(true);
        }
    });
}

#[cfg(not(windows))]
fn set_main_webview_sleep(_window: &tauri::WebviewWindow, _sleep: bool) {}

pub(crate) fn park_main_window(window: &tauri::WebviewWindow) {
    // Parking puts the renderer on the sleeping-tab path: the controller goes
    // invisible (Chromium starts its background-page purge), the memory
    // target drops to LOW, and the renderer is suspended outright.
    MAIN_WEBVIEW_SUSPENDED.store(true, Ordering::SeqCst);
    set_main_webview_sleep(window, true);
    let _ = window.hide();
}

pub(crate) fn reveal_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        MAIN_WEBVIEW_SUSPENDED.store(false, Ordering::SeqCst);
        set_main_webview_sleep(&window, false);
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

/// Periodically sums the working set of this app's WebView2 processes (plus
/// the host process and its direct children, so the managed backend is not a
/// blind spot) and emits the breakdown to the frontend memory governor.
/// WebView2 processes share the app's user-data folder, so the command-line
/// marker isolates them from other apps' WebView2 instances. While the window
/// is hidden in the tray the renderer is suspended, so the monitor stays purely
/// native — no events, no JS — and only pages the working sets out on a 60 s
/// cadence. An ordinary minimized window keeps its working set intact to make
/// restore immediate, while frontend visibility handlers still pause animation
/// and trim their bounded request caches.
/// While visible, it emits the usage breakdown every pass and reclaims once
/// usage crosses the governor's critical line, because active scrolling
/// decodes covers faster than the caches drain.
fn spawn_ledger_ticker(ledger: std::sync::Arc<crate::ledger::EventLedger>) {
    tauri::async_runtime::spawn(async move {
        let mut interval = tokio::time::interval(std::time::Duration::from_secs(1));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            interval.tick().await;
            ledger.tick();
        }
    });
}

fn spawn_memory_monitor(app: tauri::AppHandle) {
    tauri::async_runtime::spawn(async move {
        let mut system = sysinfo::System::new();
        let mut last_reclaim = std::time::Instant::now() - std::time::Duration::from_secs(60);
        loop {
            system.refresh_processes();
            let own_pid = sysinfo::Pid::from_u32(std::process::id());
            let mut total_bytes = 0_u64;
            let mut host_bytes = 0_u64;
            let mut backend_bytes = 0_u64;
            let mut webview_pids = Vec::new();
            for process in system.processes().values() {
                let is_webview = process.name().eq_ignore_ascii_case("msedgewebview2.exe")
                    && process.cmd().iter().any(|arg| {
                        let lower = arg.to_lowercase();
                        // Installed builds carry the Phoobarium product marker;
                        // debug builds still use the Cargo target name until
                        // the package rename is explicitly approved.
                        lower.contains("phoobarium") || lower.contains(env!("CARGO_PKG_NAME"))
                    });
                if is_webview {
                    total_bytes += process.memory();
                    webview_pids.push(process.pid().as_u32());
                    continue;
                }
                if process.pid() == own_pid {
                    host_bytes += process.memory();
                } else if process.parent() == Some(own_pid) {
                    // Managed backend (foobar2000 + bridge) and other direct
                    // children; WebView2 helpers are already counted above.
                    backend_bytes += process.memory();
                }
            }
            let usage = MemoryUsage {
                webview_mb: total_bytes as f64 / (1024.0 * 1024.0),
                host_mb: host_bytes as f64 / (1024.0 * 1024.0),
                backend_mb: backend_bytes as f64 / (1024.0 * 1024.0),
            };
            if let Some(window) = app.get_webview_window("main") {
                match window_memory_mode(
                    window.is_visible().unwrap_or(true),
                    window.is_minimized().unwrap_or(false),
                ) {
                    WindowMemoryMode::DeepParked => {
                        // Pure-native reclaim only. The renderer is suspended
                        // while tray-parked; emitting events or evaluating JS
                        // would wake it and defeat the sleep this loop asked for.
                        if last_reclaim.elapsed() >= std::time::Duration::from_secs(60) {
                            trim_webview_working_sets(&webview_pids);
                            last_reclaim = std::time::Instant::now();
                        }
                    }
                    WindowMemoryMode::SoftMinimized => {
                        // Keep the current page resident. In particular, do not
                        // call EmptyWorkingSet here: faulting all of those pages
                        // back in is the visible "reload" users felt on restore.
                    }
                    WindowMemoryMode::Visible => {
                        let _ = window.emit("memory-usage", &usage);
                        // Clamp the working set to a sawtooth plateau: past the
                        // elevated line every pass reclaims, so scrolling growth
                        // keeps getting pushed back instead of ratcheting up.
                        if usage.webview_mb >= ELEVATED_WEBVIEW_MB
                            && last_reclaim.elapsed() >= std::time::Duration::from_secs(10)
                        {
                            if usage.webview_mb >= CRITICAL_WEBVIEW_MB {
                                let _ = window.eval(
                                    "window.dispatchEvent(new CustomEvent('phoobarium:memory-trim'))",
                                );
                            }
                            trim_webview_working_sets(&webview_pids);
                            last_reclaim = std::time::Instant::now();
                        }
                    }
                }
            }
            tokio::time::sleep(std::time::Duration::from_secs(10)).await;
        }
    });
}

/// Forces each WebView2 process to page its working set out to the standby
/// list. The bytes are not freed, but untouched pages stay paged out, which
/// is what makes a parked app's memory reading actually fall instead of
/// idling at its peak forever. Pages the app still needs fault back in on
/// demand, so this is safe to repeat while the window is parked.
#[cfg(windows)]
fn trim_webview_working_sets(pids: &[u32]) {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::ProcessStatus::K32EmptyWorkingSet;
    use windows_sys::Win32::System::Threading::{
        OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SET_QUOTA,
    };
    for &pid in pids {
        unsafe {
            let handle = OpenProcess(
                PROCESS_SET_QUOTA | PROCESS_QUERY_LIMITED_INFORMATION,
                0,
                pid,
            );
            if handle.is_null() {
                continue;
            }
            K32EmptyWorkingSet(handle);
            CloseHandle(handle);
        }
    }
}

#[cfg(not(windows))]
fn trim_webview_working_sets(_pids: &[u32]) {}

#[cfg(test)]
mod window_memory_tests {
    use super::{window_memory_mode, WindowMemoryMode};

    #[test]
    fn minimize_is_soft_but_tray_hide_keeps_deep_reclaim() {
        assert_eq!(window_memory_mode(true, false), WindowMemoryMode::Visible);
        assert_eq!(
            window_memory_mode(true, true),
            WindowMemoryMode::SoftMinimized
        );
        assert_eq!(
            window_memory_mode(false, false),
            WindowMemoryMode::DeepParked
        );
        assert_eq!(
            window_memory_mode(false, true),
            WindowMemoryMode::DeepParked
        );
    }
}

/// Lets the frontend force a working-set reclaim (e.g. on every page switch)
/// instead of waiting for the monitor's next pass.
#[tauri::command]
async fn memory_reclaim() {
    let mut system = sysinfo::System::new();
    system.refresh_processes();
    let pids: Vec<u32> = system
        .processes()
        .values()
        .filter(|process| {
            process.name().eq_ignore_ascii_case("msedgewebview2.exe")
                && process.cmd().iter().any(|arg| {
                    let lower = arg.to_lowercase();
                    lower.contains("phoobarium") || lower.contains(env!("CARGO_PKG_NAME"))
                })
        })
        .map(|process| process.pid().as_u32())
        .collect();
    trim_webview_working_sets(&pids);
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct TrayPopupContext {
    main_visible: bool,
}

/// Tells the tray popup whether the main window is currently shown, so its
/// show/hide row can render the right label.
#[tauri::command]
fn tray_popup_get_context(app: tauri::AppHandle) -> TrayPopupContext {
    let main_visible = app
        .get_webview_window("main")
        .map(|window| window.is_visible().unwrap_or(false))
        .unwrap_or(false);
    TrayPopupContext { main_visible }
}

/// Window-level actions dispatched from the tray popup (src/tray/). The popup
/// hides first so the click feels immediate, then the action runs natively —
/// the main renderer may be suspended while parked.
#[tauri::command]
fn tray_popup_action(action: String, app: tauri::AppHandle) {
    if let Some(popup) = app.get_webview_window(tray::TRAY_POPUP_LABEL) {
        let _ = popup.hide();
    }
    match action.as_str() {
        "show" => reveal_main_window(&app),
        "hide" => {
            if let Some(window) = app.get_webview_window("main") {
                park_main_window(&window);
            }
        }
        "quit" => app.exit(0),
        other => tracing::warn!(%other, "unknown tray popup action"),
    }
}
