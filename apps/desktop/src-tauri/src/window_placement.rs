use crate::profile;
use serde::{Deserialize, Serialize};
use std::{fs, path::PathBuf, sync::Mutex};
use tauri::{Manager, PhysicalPosition, PhysicalSize, Window};

struct Placement {
    path: PathBuf,
    saved: Mutex<SavedPlacement>,
}

#[derive(Default, Deserialize, Serialize)]
struct SavedPlacement {
    normal: Option<Bounds>,
    maximized: bool,
}

#[derive(Deserialize, Serialize)]
struct Bounds {
    position: PhysicalPosition<i32>,
    size: PhysicalSize<u32>,
}

impl Bounds {
    fn read(window: &Window) -> tauri::Result<Self> {
        Ok(Self {
            position: window.outer_position()?,
            size: window.inner_size()?,
        })
    }

    fn restore(&self, window: &Window) -> tauri::Result<()> {
        if self.size.width == 0 || self.size.height == 0 {
            return Ok(());
        }
        // Check the title bar so a disconnected screen can't leave it out of reach.
        let title_x = i64::from(self.position.x) + i64::from(self.size.width) / 2;
        let title_y = i64::from(self.position.y) + 32;
        for monitor in window.available_monitors()? {
            let work_area = monitor.work_area();
            let x = i64::from(work_area.position.x);
            let y = i64::from(work_area.position.y);
            if (x..x + i64::from(work_area.size.width)).contains(&title_x)
                && (y..y + i64::from(work_area.size.height)).contains(&title_y)
            {
                window.set_position(self.position)?;
                window.set_size(PhysicalSize::new(
                    self.size.width.min(work_area.size.width),
                    self.size.height.min(work_area.size.height),
                ))?;
                break;
            }
        }
        Ok(())
    }
}

pub(crate) fn restore(window: &Window, path: PathBuf) {
    let mut saved: SavedPlacement = fs::read(&path)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default();
    if let Some(bounds) = &saved.normal {
        let _ = bounds.restore(window);
    }
    saved.normal = Bounds::read(window).ok();
    if saved.maximized {
        let _ = window.maximize();
    }
    window.manage(Placement {
        path,
        saved: Mutex::new(saved),
    });
}

pub(crate) fn record(window: &Window) {
    // Keep the last visible state while the window is minimized.
    if !matches!(window.is_visible(), Ok(true)) || !matches!(window.is_minimized(), Ok(false)) {
        return;
    }
    if let Some(placement) = window.try_state::<Placement>()
        && let Ok(maximized) = is_maximized(window)
        && let Ok(mut saved) = placement.saved.lock()
    {
        saved.maximized = maximized;
        if !maximized && let Ok(bounds) = Bounds::read(window) {
            saved.normal = Some(bounds);
        }
    }
}

#[cfg(windows)]
fn is_maximized(window: &Window) -> tauri::Result<bool> {
    use windows_sys::Win32::UI::WindowsAndMessaging::IsZoomed;

    // Windows can send a move event before Tauri updates its maximized flag.
    let hwnd = window.hwnd()?;
    Ok(unsafe { IsZoomed(hwnd.0) != 0 })
}

#[cfg(not(windows))]
fn is_maximized(window: &Window) -> tauri::Result<bool> {
    window.is_maximized()
}

pub(crate) fn save(window: &Window) {
    if !matches!(window.is_visible(), Ok(true)) {
        return;
    }
    record(window);
    if let Some(placement) = window.try_state::<Placement>()
        && let Ok(saved) = placement.saved.lock()
        && let Err(error) = profile::save_json(&placement.path, &*saved)
    {
        eprintln!("Failed to save window placement: {error:?}");
    }
}
