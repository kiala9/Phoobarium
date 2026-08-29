//! System tray: icon, tooltip, and the right-click player popup.
//!
//! Right-clicking the tray icon toggles a small borderless webview window
//! (label `tray-popup`, see `src/tray/`) anchored above the icon — the native
//! menu is intentionally unused because it cannot be styled. The popup is an
//! ordinary webview, so its transport controls go through the normal
//! `player_command` IPC path and keep working while the main window's renderer
//! is suspended. The tooltip follows the canonical player state via
//! `broadcast_player_state`, which every `player-state` broadcast funnels
//! through; a (status, track id) signature diff keeps position ticks from
//! rewriting it.

use crate::{
    models::{PlaybackStatus, PlayerState},
    state::AppState,
};
use parking_lot::Mutex;
use tauri::{
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    webview::WebviewWindowBuilder,
    AppHandle, Emitter, Manager, PhysicalPosition, WebviewUrl,
};

pub(crate) const TRAY_ICON_ID: &str = "main-tray";
pub(crate) const TRAY_POPUP_LABEL: &str = "tray-popup";
const TOOLTIP_MAX_CHARS: usize = 100;
const POPUP_WIDTH: f64 = 292.0;
/// Card content height with the playback-order row visible (see tray.css).
const POPUP_HEIGHT: f64 = 280.0;
/// Height subtracted when the Bridge exposes at most one playback order and
/// the order row is not rendered.
const POPUP_ORDER_ROW_HEIGHT: f64 = 53.0;
/// Gap between the tray icon and the popup edge, in logical pixels.
const POPUP_GAP: f64 = 10.0;

/// Remembers the last tooltip signature so position ticks don't rewrite it.
pub(crate) struct TraySync {
    last_signature: Mutex<Option<(PlaybackStatus, Option<String>)>>,
}

fn signature(player: &PlayerState) -> (PlaybackStatus, Option<String>) {
    (
        player.status.clone(),
        player.track.as_ref().map(|track| track.id.clone()),
    )
}

fn truncate(text: &str, max_chars: usize) -> String {
    let mut chars = text.chars();
    let truncated: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{truncated}…")
    } else {
        truncated
    }
}

fn tooltip_text(player: &PlayerState) -> String {
    match player.track.as_ref() {
        Some(track) => {
            let label = if track.artist.is_empty() {
                track.title.clone()
            } else {
                format!("{} – {}", track.artist, track.title)
            };
            truncate(&format!("Phoobarium — {label}"), TOOLTIP_MAX_CHARS)
        }
        None => "Phoobarium".to_string(),
    }
}

/// Mirrors the player snapshot into the tray tooltip. Called from
/// `broadcast_player_state`, which sits on every player-state broadcast path.
pub(crate) fn sync_player_state(app: &AppHandle, player: &PlayerState) {
    let Some(sync) = app.try_state::<TraySync>() else {
        return;
    };
    let signature = signature(player);
    {
        let mut last = sync.last_signature.lock();
        if last.as_ref() == Some(&signature) {
            return;
        }
        *last = Some(signature);
    }
    if let Some(tray) = app.tray_by_id(TRAY_ICON_ID) {
        let _ = tray.set_tooltip(Some(tooltip_text(player)));
    }
}

/// The single funnel for player-state broadcasts: update the tray first, then
/// notify the webviews (the main one may be suspended; its listeners catch up
/// on resume).
pub(crate) fn broadcast_player_state(app: &AppHandle, snapshot: &PlayerState) {
    sync_player_state(app, snapshot);
    let _ = app.emit("player-state", snapshot.clone());
}

pub(crate) fn icon_for_theme(theme: tauri::Theme) -> tauri::image::Image<'static> {
    if matches!(theme, tauri::Theme::Light) {
        tauri::include_image!("./icons/tray-icon-light-28.png")
    } else {
        tauri::include_image!("./icons/tray-icon-28.png")
    }
}

/// The popup hides when it loses focus; the tray click that caused the focus
/// loss arrives right after, and without this stamp the toggle would
/// immediately reopen the panel the user meant to close.
static POPUP_FOCUS_LOST_AT: std::sync::Mutex<Option<std::time::Instant>> =
    std::sync::Mutex::new(None);
const POPUP_REOPEN_SUPPRESS_MS: u128 = 400;

pub(crate) fn note_popup_focus_lost() {
    *POPUP_FOCUS_LOST_AT.lock().unwrap() = Some(std::time::Instant::now());
}

/// Toggles the player popup above the tray icon. The window is created lazily
/// and then kept alive hidden: WebView2 startup is far slower than a show, and
/// an idle static page costs little next to the main renderer it shares.
fn toggle_popup(app: &AppHandle, icon_rect: tauri::Rect) {
    if let Some(window) = app.get_webview_window(TRAY_POPUP_LABEL) {
        if window.is_visible().unwrap_or(false) {
            let _ = window.hide();
            return;
        }
        // The right-click that just focus-hid the open popup lands here next;
        // treat it as the close the user asked for, not a reopen.
        let just_closed_by_click = POPUP_FOCUS_LOST_AT
            .lock()
            .unwrap()
            .take()
            .is_some_and(|instant| instant.elapsed().as_millis() < POPUP_REOPEN_SUPPRESS_MS);
        if just_closed_by_click {
            return;
        }
    } else {
        let builder = WebviewWindowBuilder::new(
            app,
            TRAY_POPUP_LABEL,
            WebviewUrl::App("tray.html".into()),
        )
        .title("Phoobarium")
        .inner_size(POPUP_WIDTH, POPUP_HEIGHT)
        .resizable(false)
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .visible(false);
        if let Err(error) = builder.build() {
            tracing::warn!(%error, "tray popup window could not be created");
            return;
        }
    }
    let Some(window) = app.get_webview_window(TRAY_POPUP_LABEL) else {
        return;
    };

    // The height hugs the content: the playback-order row renders only when
    // the Bridge advertises more than one order. Sizing is enforced on every
    // show so nothing (saved state, DPI change) leaves a void below the card.
    let order_row_visible = app
        .state::<AppState>()
        .player
        .lock()
        .available_playback_orders
        .len()
        > 1;
    let popup_height = if order_row_visible {
        POPUP_HEIGHT
    } else {
        POPUP_HEIGHT - POPUP_ORDER_ROW_HEIGHT
    };
    let _ = window.set_size(tauri::LogicalSize::new(POPUP_WIDTH, popup_height));

    // The tray icon rect arrives in physical pixels; window sizing is logical,
    // so convert through the target monitor's scale factor before clamping the
    // popup into the work area (keeps it off the taskbar and screen edges).
    let (anchor_x, anchor_y) = physical_position(icon_rect.position);
    let (icon_width, icon_height) = physical_size(icon_rect.size);
    let (scale_factor, work_x, work_y, work_right, work_bottom) = app
        .monitor_from_point(anchor_x, anchor_y)
        .ok()
        .flatten()
        .map(|monitor| {
            let area = monitor.work_area();
            (
                monitor.scale_factor(),
                area.position.x as f64,
                area.position.y as f64,
                area.position.x as f64 + area.size.width as f64,
                area.position.y as f64 + area.size.height as f64,
            )
        })
        .unwrap_or((1.0, 0.0, 0.0, f64::MAX / 2.0, f64::MAX / 2.0));
    let width = POPUP_WIDTH * scale_factor;
    let height = popup_height * scale_factor;
    let gap = POPUP_GAP * scale_factor;
    let icon_center_x = anchor_x + icon_width / 2.0;
    let mut x = icon_center_x - width / 2.0;
    let mut y = anchor_y - height - gap;
    x = x.clamp(work_x + gap, (work_right - width - gap).max(work_x + gap));
    // A taskbar parked on the top edge leaves no room above the icon; flip the
    // popup below it instead.
    if y < work_y + gap {
        y = anchor_y + icon_height + gap;
    }
    y = y.clamp(work_y + gap, (work_bottom - height - gap).max(work_y + gap));
    let _ = window.set_position(PhysicalPosition::new(x, y));
    let _ = window.show();
    let _ = window.set_focus();
}

fn physical_position(position: tauri::Position) -> (f64, f64) {
    match position {
        tauri::Position::Physical(point) => (point.x as f64, point.y as f64),
        tauri::Position::Logical(point) => (point.x, point.y),
    }
}

fn physical_size(size: tauri::Size) -> (f64, f64) {
    match size {
        tauri::Size::Physical(size) => (size.width as f64, size.height as f64),
        tauri::Size::Logical(size) => (size.width, size.height),
    }
}

pub(crate) fn setup(app: &tauri::App, theme: tauri::Theme) -> tauri::Result<()> {
    let player = app.state::<AppState>().player.lock().clone();
    app.manage(TraySync {
        last_signature: Mutex::new(Some(signature(&player))),
    });

    let builder = TrayIconBuilder::with_id(TRAY_ICON_ID)
        .icon(icon_for_theme(theme))
        .tooltip(tooltip_text(&player))
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button,
                button_state: MouseButtonState::Up,
                rect,
                ..
            } = event
            {
                match button {
                    MouseButton::Left => crate::reveal_main_window(tray.app_handle()),
                    MouseButton::Right => toggle_popup(tray.app_handle(), rect),
                    _ => {}
                }
            }
        });
    builder.build(app)?;
    Ok(())
}
