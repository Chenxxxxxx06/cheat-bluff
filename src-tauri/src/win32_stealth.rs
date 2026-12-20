use serde::{Deserialize, Serialize};

pub const WDA_NONE: u32 = 0x0000_0000;
pub const WDA_MONITOR: u32 = 0x0000_0001;
pub const WDA_EXCLUDEFROMCAPTURE: u32 = 0x0000_0011;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StealthStatus {
    pub enabled: bool,
    pub overlay_locked: bool,
    pub affinity: u32,
    pub mode: String,
    pub platform_supported: bool,
}

#[derive(Debug, Clone)]
pub struct CapturedFrame {
    pub bgra: Vec<u8>,
    pub width: u32,
    pub height: u32,
}

#[cfg(windows)]
mod win_impl {
    use super::*;
    use anyhow::{anyhow, Result};
    use std::mem::size_of;
    use windows::Win32::Foundation::{HWND, RECT};
    use windows::Win32::Graphics::Gdi::{
        BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC,
        GetDIBits, GetMonitorInfoW, MonitorFromPoint, MonitorFromWindow, ReleaseDC, SelectObject,
        BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, MONITORINFO,
        MONITOR_DEFAULTTONEAREST, SRCCOPY,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        GetCursorPos, GetForegroundWindow, GetWindowDisplayAffinity, GetWindowLongPtrW,
        GetWindowRect, SetWindowDisplayAffinity, SetWindowLongPtrW, SetWindowPos, ShowWindow,
        GWL_EXSTYLE, HWND_TOPMOST, SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
        SWP_NOZORDER, SW_SHOWNOACTIVATE, WINDOW_DISPLAY_AFFINITY, WS_EX_APPWINDOW,
        WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TRANSPARENT,
    };

    pub fn apply_capture_stealth(hwnd_raw: isize, enabled: bool) -> (bool, u32, String) {
        if hwnd_raw == 0 {
            return (false, WDA_NONE, "destroyed".to_string());
        }
        let hwnd = HWND(hwnd_raw as *mut _);
        let target = if enabled {
            WDA_EXCLUDEFROMCAPTURE
        } else {
            WDA_NONE
        };
        unsafe {
            let set_res = SetWindowDisplayAffinity(hwnd, WINDOW_DISPLAY_AFFINITY(target));
            if enabled && set_res.is_err() {
                // Fallback for older Windows 10 builds (< 2004) where WDA_EXCLUDEFROMCAPTURE is unsupported
                let _ = SetWindowDisplayAffinity(hwnd, WINDOW_DISPLAY_AFFINITY(WDA_MONITOR));
            }
            let mut actual: u32 = 0;
            if GetWindowDisplayAffinity(hwnd, &mut actual).is_ok() {
                let mode = match actual {
                    WDA_EXCLUDEFROMCAPTURE => "exclude_from_capture",
                    WDA_MONITOR => "monitor_blackout",
                    _ => "visible",
                }
                .to_string();
                let applied = if enabled {
                    actual == WDA_EXCLUDEFROMCAPTURE || actual == WDA_MONITOR
                } else {
                    actual == WDA_NONE
                };
                return (applied, actual, mode);
            }
        }
        (
            false,
            if enabled { WDA_EXCLUDEFROMCAPTURE } else { WDA_NONE },
            if enabled { "exclude_from_capture" } else { "visible" }.to_string(),
        )
    }

    pub fn apply_overlay_ex_styles(hwnd_raw: isize, passive: bool, allow_activate: bool) -> bool {
        if hwnd_raw == 0 {
            return false;
        }
        let hwnd = HWND(hwnd_raw as *mut _);
        unsafe {
            let current = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
            let tool = WS_EX_TOOLWINDOW.0 as isize;
            let app = WS_EX_APPWINDOW.0 as isize;
            let no_act = WS_EX_NOACTIVATE.0 as isize;
            let transparent = WS_EX_TRANSPARENT.0 as isize;

            let mut next = (current | tool) & !app;
            if passive || !allow_activate {
                next |= no_act;
            } else {
                next &= !no_act;
            }
            if passive {
                next |= transparent;
            } else {
                next &= !transparent;
            }
            if next != current {
                SetWindowLongPtrW(hwnd, GWL_EXSTYLE, next);
                let _ = SetWindowPos(
                    hwnd,
                    HWND::default(),
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
                );
            }
            true
        }
    }

    pub fn show_overlay_inactive(hwnd_raw: isize) {
        if hwnd_raw == 0 {
            return;
        }
        let hwnd = HWND(hwnd_raw as *mut _);
        unsafe {
            let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
            let _ = SetWindowPos(
                hwnd,
                HWND_TOPMOST,
                0,
                0,
                0,
                0,
                SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE,
            );
        }
    }

    fn resolve_target_monitor_rect(ignore_hwnds: &[isize]) -> RECT {
        unsafe {
            let fg = GetForegroundWindow();
            let fg_raw = fg.0 as isize;
            let hmon = if fg_raw != 0 && !ignore_hwnds.contains(&fg_raw) {
                let mut r = RECT::default();
                if GetWindowRect(fg, &mut r).is_ok()
                    && (r.right - r.left) >= 80
                    && (r.bottom - r.top) >= 60
                {
                    MonitorFromWindow(fg, MONITOR_DEFAULTTONEAREST)
                } else {
                    let mut pt = windows::Win32::Foundation::POINT::default();
                    let _ = GetCursorPos(&mut pt);
                    MonitorFromPoint(pt, MONITOR_DEFAULTTONEAREST)
                }
            } else {
                let mut pt = windows::Win32::Foundation::POINT::default();
                let _ = GetCursorPos(&mut pt);
                MonitorFromPoint(pt, MONITOR_DEFAULTTONEAREST)
            };

            let mut info = MONITORINFO {
                cbSize: size_of::<MONITORINFO>() as u32,
                ..Default::default()
            };
            if GetMonitorInfoW(hmon, &mut info).as_bool() {
                return info.rcMonitor;
            }
            RECT {
                left: 0,
                top: 0,
                right: 1920,
                bottom: 1080,
            }
        }
    }

    /// Captures the foreground non-self monitor into a top-down 32-bit BGRA buffer.
    /// Because our overlay & main windows have WDA_EXCLUDEFROMCAPTURE, Windows automatically
    /// excludes them from BitBlt captures!
    pub fn capture_screen_bgra(ignore_hwnds: &[isize]) -> Result<CapturedFrame> {
        let rect = resolve_target_monitor_rect(ignore_hwnds);
        let width = (rect.right - rect.left).max(1);
        let height = (rect.bottom - rect.top).max(1);

        unsafe {
            let screen_dc = GetDC(HWND::default());
            if screen_dc.is_invalid() {
                return Err(anyhow!("GetDC failed"));
            }
            let mem_dc = CreateCompatibleDC(screen_dc);
            if mem_dc.is_invalid() {
                let _ = ReleaseDC(HWND::default(), screen_dc);
                return Err(anyhow!("CreateCompatibleDC failed"));
            }
            let bitmap = CreateCompatibleBitmap(screen_dc, width, height);
            if bitmap.is_invalid() {
                let _ = DeleteDC(mem_dc);
                let _ = ReleaseDC(HWND::default(), screen_dc);
                return Err(anyhow!("CreateCompatibleBitmap failed"));
            }
            let prev = SelectObject(mem_dc, bitmap);
            let blt_ok = BitBlt(
                mem_dc,
                0,
                0,
                width,
                height,
                screen_dc,
                rect.left,
                rect.top,
                SRCCOPY,
            )
            .is_ok();

            let mut bmi = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: width,
                    biHeight: -height, // top-down DIB
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB.0,
                    ..Default::default()
                },
                ..Default::default()
            };

            let byte_len = (width as usize) * (height as usize) * 4;
            let mut bgra = vec![0u8; byte_len];
            let rows = if blt_ok {
                GetDIBits(
                    mem_dc,
                    bitmap,
                    0,
                    height as u32,
                    Some(bgra.as_mut_ptr() as *mut _),
                    &mut bmi,
                    DIB_RGB_COLORS,
                )
            } else {
                0
            };

            SelectObject(mem_dc, prev);
            let _ = DeleteObject(bitmap);
            let _ = DeleteDC(mem_dc);
            let _ = ReleaseDC(HWND::default(), screen_dc);

            if !blt_ok || rows == 0 {
                return Err(anyhow!("screen capture failed"));
            }

            Ok(CapturedFrame {
                bgra,
                width: width as u32,
                height: height as u32,
            })
        }
    }

    pub fn get_primary_work_area() -> (i32, i32, i32, i32) {
        unsafe {
            let mut pt = windows::Win32::Foundation::POINT::default();
            let _ = GetCursorPos(&mut pt);
            let hmon = MonitorFromPoint(pt, MONITOR_DEFAULTTONEAREST);
            let mut info = MONITORINFO {
                cbSize: size_of::<MONITORINFO>() as u32,
                ..Default::default()
            };
            if GetMonitorInfoW(hmon, &mut info).as_bool() {
                let r = info.rcWork;
                return (r.left, r.top, r.right - r.left, r.bottom - r.top);
            }
            (0, 0, 1920, 1040)
        }
    }
}

#[cfg(not(windows))]
mod win_impl {
    use super::*;
    use anyhow::{anyhow, Result};

    pub fn apply_capture_stealth(_hwnd_raw: isize, enabled: bool) -> (bool, u32, String) {
        (
            false,
            if enabled { WDA_EXCLUDEFROMCAPTURE } else { WDA_NONE },
            "unsupported".to_string(),
        )
    }

    pub fn apply_overlay_ex_styles(_hwnd_raw: isize, _passive: bool, _allow_activate: bool) -> bool {
        false
    }

    pub fn show_overlay_inactive(_hwnd_raw: isize) {}

    pub fn capture_screen_bgra(_ignore_hwnds: &[isize]) -> Result<CapturedFrame> {
        Err(anyhow!("screen capture only supported on Windows"))
    }

    pub fn get_primary_work_area() -> (i32, i32, i32, i32) {
        (0, 0, 1920, 1040)
    }
}

pub use win_impl::{
    apply_capture_stealth, apply_overlay_ex_styles, capture_screen_bgra, get_primary_work_area,
    show_overlay_inactive,
};

/// Convert BGRA frame (downscaled to max 1440px edge for fast vision API calls) to base64 JPEG/PNG.
pub fn encode_frame_for_vision(frame: &CapturedFrame, max_edge: u32) -> anyhow::Result<(String, u32, u32)> {
    use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
    use image::{imageops::FilterType, DynamicImage, ImageFormat, RgbaImage};
    use std::io::Cursor;

    let mut rgba = Vec::with_capacity(frame.bgra.len());
    for px in frame.bgra.as_chunks::<4>().0 {
        rgba.push(px[2]); // R
        rgba.push(px[1]); // G
        rgba.push(px[0]); // B
        rgba.push(255);   // A
    }
    let img = RgbaImage::from_raw(frame.width, frame.height, rgba)
        .ok_or_else(|| anyhow::anyhow!("invalid BGRA buffer dimensions"))?;
    let mut dyn_img = DynamicImage::ImageRgba8(img);
    let (mut w, mut h) = (frame.width, frame.height);
    if w > max_edge || h > max_edge {
        let scale = (max_edge as f32) / (w.max(h) as f32);
        w = ((w as f32) * scale).round().max(1.0) as u32;
        h = ((h as f32) * scale).round().max(1.0) as u32;
        dyn_img = dyn_img.resize(w, h, FilterType::Triangle);
    }
    let rgb = dyn_img.to_rgb8();
    let mut out = Cursor::new(Vec::new());
    DynamicImage::ImageRgb8(rgb).write_to(&mut out, ImageFormat::Jpeg)?;
    Ok((B64.encode(out.into_inner()), w, h))
}
