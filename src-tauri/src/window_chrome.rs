//! Native hit testing for the custom title bar.
//!
//! Tauri's drag region preserves dragging and double-click maximize, but a
//! borderless window does not expose a native maximize hit target to Windows
//! 11. Returning `HTMAXBUTTON` over our green maximize control lets the shell
//! show Snap Layouts while keeping the title bar fully custom-drawn.

#[cfg(windows)]
mod windows {
    use tauri::WebviewWindow;
    use windows_sys::Win32::{
        Foundation::{HWND, LPARAM, LRESULT, POINT, RECT, WPARAM},
        Graphics::Gdi::ScreenToClient,
        UI::{
            HiDpi::GetDpiForWindow,
            Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
            WindowsAndMessaging::{GetClientRect, HTMAXBUTTON, WM_NCDESTROY, WM_NCHITTEST},
        },
    };

    const SUBCLASS_ID: usize = 0x464F_4F42;

    pub fn install(window: &WebviewWindow) -> tauri::Result<()> {
        let hwnd = window.hwnd()?.0 as HWND;
        // SAFETY: `hwnd` is the live Tauri top-level window. The callback is a
        // process-lifetime function and removes itself during `WM_NCDESTROY`.
        let installed =
            unsafe { SetWindowSubclass(hwnd, Some(custom_titlebar_proc), SUBCLASS_ID, 0) };
        if installed == 0 {
            return Err(tauri::Error::Io(std::io::Error::last_os_error()));
        }
        Ok(())
    }

    unsafe extern "system" fn custom_titlebar_proc(
        hwnd: HWND,
        message: u32,
        wparam: WPARAM,
        lparam: LPARAM,
        subclass_id: usize,
        _ref_data: usize,
    ) -> LRESULT {
        if message == WM_NCHITTEST && is_maximize_button(hwnd, lparam) {
            return HTMAXBUTTON as LRESULT;
        }

        if message == WM_NCDESTROY {
            // SAFETY: this removes the exact callback/id installed above.
            unsafe {
                RemoveWindowSubclass(hwnd, Some(custom_titlebar_proc), subclass_id);
            }
        }

        // SAFETY: every message not handled here is forwarded to the existing
        // subclass chain, preserving Tauri/winit resize and DPI behavior.
        unsafe { DefSubclassProc(hwnd, message, wparam, lparam) }
    }

    fn is_maximize_button(hwnd: HWND, lparam: LPARAM) -> bool {
        let mut point = POINT {
            x: (lparam as u32 & 0xffff) as u16 as i16 as i32,
            y: ((lparam as u32 >> 16) & 0xffff) as u16 as i16 as i32,
        };
        // SAFETY: `point` is valid and `hwnd` is owned by this process.
        if unsafe { ScreenToClient(hwnd, &mut point) } == 0 {
            return false;
        }

        // The controls are now Windows-style controls pinned to the right edge
        // of the custom title bar. Derive the hit target from the client width
        // instead of hard-coding the old macOS traffic-light coordinates. This
        // keeps Snap Layouts working after resize, DPI changes, and on a second
        // monitor.
        let mut client = RECT {
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
        };
        // SAFETY: `client` is a valid out-parameter for the live top-level
        // window. `GetClientRect` returns client coordinates, which are exactly
        // the coordinates used by `ScreenToClient` above.
        if unsafe { GetClientRect(hwnd, &mut client) } == 0 {
            return false;
        }

        let dpi = unsafe { GetDpiForWindow(hwnd) }.max(96) as i32;
        let scale = |logical: i32| logical * dpi / 96;
        let control_width = scale(46);
        let titlebar_height = scale(42);
        let right_edge = client.right;
        let maximize_left = right_edge - control_width * 2;
        let maximize_right = right_edge - control_width;
        point.x >= maximize_left
            && point.x < maximize_right
            && point.y >= 0
            && point.y < titlebar_height
    }
}

#[cfg(windows)]
pub use windows::install;

#[cfg(not(windows))]
pub fn install(_window: &tauri::WebviewWindow) -> tauri::Result<()> {
    Ok(())
}
