use std::time::Duration;

const AWAY_AFTER: Duration = Duration::from_secs(10 * 60);

#[tauri::command]
pub(crate) async fn system_idle() -> Option<bool> {
    tauri::async_runtime::spawn_blocking(|| idle_time().map(is_away))
        .await
        .ok()
        .flatten()
}

fn is_away(idle: Duration) -> bool {
    idle >= AWAY_AFTER
}

#[cfg(target_os = "windows")]
fn idle_time() -> Option<Duration> {
    use windows_sys::Win32::{
        System::SystemInformation::GetTickCount,
        UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO},
    };

    let mut input = LASTINPUTINFO {
        cbSize: size_of::<LASTINPUTINFO>() as u32,
        dwTime: 0,
    };
    // The OS writes to the initialized structure. Both clocks are 32-bit uptime ticks.
    unsafe {
        if GetLastInputInfo(&mut input) == 0 {
            return None;
        }
        let milliseconds = GetTickCount().wrapping_sub(input.dwTime);
        // An input timestamp can be slightly ahead of the sampled clock.
        Some(Duration::from_millis(u64::from(
            i32::try_from(milliseconds).unwrap_or_default() as u32,
        )))
    }
}

#[cfg(target_os = "macos")]
fn idle_time() -> Option<Duration> {
    const HID_SYSTEM_STATE: i32 = 1;
    const ANY_INPUT_EVENT: u32 = u32::MAX;

    #[link(name = "CoreGraphics", kind = "framework")]
    unsafe extern "C" {
        fn CGEventSourceSecondsSinceLastEventType(state_id: i32, event_type: u32) -> f64;
    }

    // The call queries the combined hardware input state and takes no pointers.
    let seconds =
        unsafe { CGEventSourceSecondsSinceLastEventType(HID_SYSTEM_STATE, ANY_INPUT_EVENT) };
    Duration::try_from_secs_f64(seconds).ok()
}

#[cfg(target_os = "linux")]
fn idle_time() -> Option<Duration> {
    use x11rb::{connection::Connection, protocol::screensaver::ConnectionExt};

    if std::env::var("XDG_SESSION_TYPE")
        .is_ok_and(|session| session.eq_ignore_ascii_case("wayland"))
        || std::env::var_os("WAYLAND_DISPLAY").is_some_and(|display| !display.is_empty())
    {
        // Xwayland only sees X11 clients. Ask the compositor for session-wide idle time.
        let connection = zbus::blocking::Connection::session().ok()?;
        let monitor = zbus::blocking::Proxy::new(
            &connection,
            "org.gnome.Mutter.IdleMonitor",
            "/org/gnome/Mutter/IdleMonitor/Core",
            "org.gnome.Mutter.IdleMonitor",
        )
        .ok()?;
        let milliseconds: u64 = monitor.call("GetIdletime", &()).ok()?;
        return Some(Duration::from_millis(milliseconds));
    }

    let (connection, screen) = x11rb::connect(None).ok()?;
    let root = connection.setup().roots.get(screen)?.root;
    let idle = connection
        .screensaver_query_info(root)
        .ok()?
        .reply()
        .ok()?
        .ms_since_user_input;
    Some(Duration::from_millis(u64::from(idle)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn away_starts_at_ten_minutes_and_clears_after_input() {
        assert!(!is_away(Duration::from_millis(599_999)));
        assert!(is_away(Duration::from_secs(600)));
        assert!(!is_away(Duration::ZERO));
    }
}
