use crate::desktop::{MAIN, SETUP};
use protocol::native::{BackgroundInfo, NativeError, TOGGLE_MICROPHONE_EVENT, TrayMicrophone};
use tauri::{
    App, AppHandle, Emitter, EventTarget, Manager, State, WebviewWindow, Window, WindowEvent, Wry,
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
};
use tauri_plugin_global_shortcut::{Code, Modifiers, Shortcut, ShortcutState};
use tauri_plugin_notification::NotificationExt;

const TRAY: &str = "xeoncraft";
const SHOW: &str = "show";
const MUTE: &str = "mute";
const QUIT: &str = "quit";

pub(crate) struct Background {
    microphone: Option<MenuItem<Wry>>,
    shortcut: Option<&'static str>,
}

pub(crate) fn setup(app: &App) {
    let microphone = install_tray(app)
        .map_err(|error| {
            eprintln!("Не удалось создать системный трей: {error}");
        })
        .ok();
    let shortcut = install_shortcut(app.handle());
    app.manage(Background {
        microphone,
        shortcut,
    });
}

fn install_tray(app: &App) -> tauri::Result<MenuItem<Wry>> {
    let open = MenuItem::with_id(app, SHOW, "Открыть Xeoncraft", true, None::<&str>)?;
    let microphone = MenuItem::with_id(app, MUTE, "Выключить микрофон", false, None::<&str>)?;
    let quit = MenuItem::with_id(app, QUIT, "Завершить работу", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &microphone, &quit])?;
    let tray = TrayIconBuilder::with_id(TRAY)
        .menu(&menu)
        .tooltip("Xeoncraft")
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            SHOW => show_window(app),
            MUTE => toggle_microphone(app),
            QUIT => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if matches!(
                event,
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                }
            ) {
                show_window(tray.app_handle());
            }
        });
    let tray = match app.default_window_icon() {
        Some(icon) => tray.icon(icon.clone()),
        None => tray,
    };
    tray.build(app)?;
    Ok(microphone)
}

fn show_window(app: &AppHandle) {
    if let Some(window) = app
        .get_webview_window(MAIN)
        .or_else(|| app.get_webview_window(SETUP))
    {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

fn install_shortcut(app: &AppHandle) -> Option<&'static str> {
    #[cfg(target_os = "linux")]
    if std::env::var("XDG_SESSION_TYPE").is_ok_and(|value| value.eq_ignore_ascii_case("wayland"))
        || std::env::var_os("WAYLAND_DISPLAY").is_some_and(|value| !value.is_empty())
    {
        return None;
    }
    let (modifier, label) = if cfg!(target_os = "macos") {
        (Modifiers::SUPER, "⌘⇧M")
    } else {
        (Modifiers::CONTROL, "Ctrl+Shift+M")
    };
    let shortcut = Shortcut::new(Some(modifier | Modifiers::SHIFT), Code::KeyM);
    let plugin = tauri_plugin_global_shortcut::Builder::new()
        .with_shortcut(shortcut)
        .ok()?
        .with_handler(|app, _, event| {
            if event.state() == ShortcutState::Pressed {
                toggle_microphone(app);
            }
        })
        .build();
    match app.plugin(plugin) {
        Ok(()) => Some(label),
        Err(error) => {
            eprintln!("Глобальный хоткей недоступен: {error}");
            None
        }
    }
}

fn toggle_microphone(app: &AppHandle) {
    if app.get_webview_window(MAIN).is_some() {
        let _ = app.emit_to(
            EventTarget::webview_window(MAIN),
            TOGGLE_MICROPHONE_EVENT,
            (),
        );
    }
}

pub(crate) fn window_event(window: &Window, event: &WindowEvent) {
    if window.label() == MAIN
        && matches!(event, WindowEvent::Destroyed)
        && let Some(background) = window.try_state::<Background>()
        && let Some(microphone) = &background.microphone
    {
        let _ = microphone.set_enabled(false);
    }
}

#[tauri::command]
pub(crate) fn background_info(background: State<'_, Background>) -> BackgroundInfo {
    BackgroundInfo {
        tray_available: background.microphone.is_some(),
        mute_shortcut: background.shortcut.map(str::to_owned),
    }
}

#[tauri::command]
pub(crate) fn hide_to_tray(window: WebviewWindow) -> Result<(), NativeError> {
    if window.app_handle().tray_by_id(TRAY).is_none() {
        return Err(NativeError::Window);
    }
    window.hide().map_err(|_| NativeError::Window)
}

#[tauri::command]
pub(crate) fn set_tray_microphone(
    state: TrayMicrophone,
    background: State<'_, Background>,
) -> Result<(), NativeError> {
    if let Some(microphone) = &background.microphone {
        let label = if state.muted {
            "Включить микрофон"
        } else {
            "Выключить микрофон"
        };
        microphone
            .set_text(label)
            .map_err(|_| NativeError::Window)?;
        microphone
            .set_enabled(state.available)
            .map_err(|_| NativeError::Window)?;
    }
    Ok(())
}

#[tauri::command]
pub(crate) fn notify_chat_message(
    window: WebviewWindow,
    channel: String,
    mention: bool,
) -> Result<(), NativeError> {
    if !mention {
        let visible = window.is_visible().map_err(|_| NativeError::Window)?;
        let minimized = window.is_minimized().map_err(|_| NativeError::Window)?;
        let focused = window.is_focused().map_err(|_| NativeError::Window)?;
        if visible && !minimized && focused {
            return Ok(());
        }
    }
    let channel: String = channel
        .chars()
        .filter(|ch| !ch.is_control())
        .take(80)
        .collect();
    let body = if mention {
        format!("Вас упомянули в канале «{channel}»")
    } else {
        format!("Новое сообщение в канале «{channel}»")
    };
    window
        .app_handle()
        .notification()
        .builder()
        .title("Xeoncraft")
        .body(body)
        .show()
        .map_err(|_| NativeError::Notification)
}
