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
        Foundation::{HWND, LPARAM, LRESULT, POINT, WPARAM},
        Graphics::Gdi::ScreenToClient,
        UI::{
            HiDpi::GetDpiForWindow,
            Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
            WindowsAndMessaging::{HTMAXBUTTON, WM_NCDESTROY, WM_NCHITTEST},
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

        // CSS positions the green control at x=54..66 and inside a 42px bar.
        // A slightly larger native target makes Snap discoverable without
        // swallowing the adjacent minimize or history controls.
        let dpi = unsafe { GetDpiForWindow(hwnd) }.max(96) as i32;
        let scale = |logical: i32| logical * dpi / 96;
        point.x >= scale(49) && point.x <= scale(72) && point.y >= 0 && point.y <= scale(42)
    }
}

#[cfg(windows)]
pub use windows::install;

#[cfg(not(windows))]
pub fn install(_window: &tauri::WebviewWindow) -> tauri::Result<()> {
    Ok(())
}
