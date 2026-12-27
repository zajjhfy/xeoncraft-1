use crate::{
    desktop::{MAIN, SETUP, SHELL},
    profile,
};
use protocol::native::{
    AppIconPreference, BackgroundInfo, CHECK_UPDATES_EVENT, LEAVE_VOICE_EVENT, NativeError,
    TOGGLE_DEAFEN_EVENT, TOGGLE_MICROPHONE_EVENT, TrayVoice, VoiceShortcuts,
};
use std::{fs, path::PathBuf, sync::Mutex};
use tauri::{
    App, AppHandle, Emitter, EventTarget, Manager, State, Window, WindowEvent, Wry,
    image::Image,
    menu::{IsMenuItem, Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};
use tauri_plugin_notification::NotificationExt;

pub(crate) const TRAY: &str = "xeoncraft";
const TITLE: &str = "title";
const SHOW: &str = "show";
const MUTE: &str = "mute";
const DEAFEN: &str = "deafen";
const LEAVE_VOICE: &str = "leave-voice";
const CHECK_UPDATES: &str = "check-updates";
const QUIT: &str = "quit";
const VOICE_INSERT_INDEX: usize = 4;

#[derive(Default)]
struct RegisteredShortcuts {
    mute: Option<(String, Shortcut)>,
    deafen: Option<(String, Shortcut)>,
}

pub(crate) struct Background {
    tray: Option<TrayMenu>,
    close_to_tray_path: PathBuf,
    close_to_tray: Mutex<bool>,
    global_shortcuts_available: bool,
    shortcuts: Mutex<RegisteredShortcuts>,
}

#[derive(Default)]
struct TrayVoiceState {
    voice_present: bool,
    muted: bool,
    deafened: bool,
    speaking: bool,
}

fn effective_tray_speaking(voice: Option<&TrayVoice>) -> bool {
    voice.is_some_and(|v| v.speaking && !v.muted && !v.deafened)
}

struct TrayMenu {
    menu: Menu<Wry>,
    microphone: MenuItem<Wry>,
    sound: MenuItem<Wry>,
    leave: MenuItem<Wry>,
    voice_separator: PredefinedMenuItem<Wry>,
    speaking_icon: Image<'static>,
    state: Mutex<TrayVoiceState>,
}

impl TrayMenu {
    fn set_voice(&self, app: &AppHandle, voice: Option<TrayVoice>) -> tauri::Result<()> {
        let next_speaking = effective_tray_speaking(voice.as_ref());
        let speaking_changed = {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(voice) = &voice {
                if !state.voice_present || state.muted != voice.muted {
                    self.microphone.set_text(if voice.muted {
                        "Включить микрофон"
                    } else {
                        "Выключить микрофон"
                    })?;
                    state.muted = voice.muted;
                }
                if !state.voice_present || state.deafened != voice.deafened {
                    self.sound.set_text(if voice.deafened {
                        "Включить звук"
                    } else {
                        "Выключить звук"
                    })?;
                    state.deafened = voice.deafened;
                }
            } else {
                state.muted = false;
                state.deafened = false;
            }
            if voice.is_some() && !state.voice_present {
                let voice_items: [&dyn IsMenuItem<Wry>; 4] = [
                    &self.microphone,
                    &self.sound,
                    &self.leave,
                    &self.voice_separator,
                ];
                for (index, item) in voice_items.into_iter().enumerate() {
                    self.menu.insert(item, VOICE_INSERT_INDEX + index)?;
                }
                state.voice_present = true;
            } else if voice.is_none() && state.voice_present {
                let voice_items: [&dyn IsMenuItem<Wry>; 4] = [
                    &self.voice_separator,
                    &self.leave,
                    &self.sound,
                    &self.microphone,
                ];
                for item in voice_items {
                    self.menu.remove(item)?;
                }
                state.voice_present = false;
            }
            let changed = next_speaking != state.speaking;
            state.speaking = next_speaking;
            changed
        };
        if speaking_changed && let Some(tray) = app.tray_by_id(TRAY) {
            let icon = if next_speaking {
                self.speaking_icon.clone()
            } else {
                crate::app_icon::current_image(app)
            };
            let _ = tray.set_icon(Some(icon));
        }
        Ok(())
    }

    fn is_speaking(&self) -> bool {
        self.state
            .lock()
            .map(|state| state.speaking)
            .unwrap_or(false)
    }
}

pub(crate) fn setup(app: &App, close_to_tray_path: PathBuf, initial_icon: &AppIconPreference) {
    let tray = install_tray(app, initial_icon)
        .map_err(|error| {
            eprintln!("Не удалось создать системный трей: {error}");
        })
        .ok();
    let close_to_tray = fs::read(&close_to_tray_path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<bool>(&bytes).ok())
        .unwrap_or_default();
    let global_shortcuts_available = install_shortcut_plugin(app.handle());
    let mut registered = RegisteredShortcuts::default();
    if global_shortcuts_available {
        let default_mute = if cfg!(target_os = "macos") {
            "Meta+Shift+KeyM"
        } else {
            "Ctrl+Shift+KeyM"
        };
        let default_deafen = if cfg!(target_os = "macos") {
            "Meta+Shift+KeyD"
        } else {
            "Ctrl+Shift+KeyD"
        };
        registered.mute = register_one(app.handle(), default_mute);
        registered.deafen = register_one(app.handle(), default_deafen);
    }
    app.manage(Background {
        tray,
        close_to_tray_path,
        close_to_tray: Mutex::new(close_to_tray),
        global_shortcuts_available,
        shortcuts: Mutex::new(registered),
    });
}

fn install_tray(app: &App, initial_icon: &AppIconPreference) -> tauri::Result<TrayMenu> {
    let title = MenuItem::with_id(app, TITLE, "xeoncraft", false, None::<&str>)?;
    let sep_title = PredefinedMenuItem::separator(app)?;
    let open = MenuItem::with_id(app, SHOW, "Открыть xeoncraft", true, None::<&str>)?;
    let sep_open = PredefinedMenuItem::separator(app)?;
    let microphone = MenuItem::with_id(app, MUTE, "Выключить микрофон", true, None::<&str>)?;
    let sound = MenuItem::with_id(app, DEAFEN, "Выключить звук", true, None::<&str>)?;
    let leave = MenuItem::with_id(
        app,
        LEAVE_VOICE,
        "Выйти из голосового канала",
        true,
        None::<&str>,
    )?;
    let voice_separator = PredefinedMenuItem::separator(app)?;
    let updates = MenuItem::with_id(
        app,
        CHECK_UPDATES,
        "Проверить обновления",
        true,
        None::<&str>,
    )?;
    let sep_quit = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, QUIT, "Завершить работу", true, None::<&str>)?;
    let menu = Menu::with_items(
        app,
        &[
            &title, &sep_title, &open, &sep_open, &updates, &sep_quit, &quit,
        ],
    )?;
    let tray = TrayIconBuilder::with_id(TRAY)
        .menu(&menu)
        .tooltip("xeoncraft")
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            SHOW => show_window(app),
            MUTE => emit_voice_action(app, TOGGLE_MICROPHONE_EVENT),
            DEAFEN => emit_voice_action(app, TOGGLE_DEAFEN_EVENT),
            LEAVE_VOICE => emit_voice_action(app, LEAVE_VOICE_EVENT),
            CHECK_UPDATES => {
                show_window(app);
                let target = if app.get_webview(MAIN).is_some() {
                    MAIN
                } else {
                    SETUP
                };
                let _ = app.emit_to(EventTarget::webview(target), CHECK_UPDATES_EVENT, ());
            }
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
    let tray = tray.icon(crate::app_icon::initial_image(initial_icon));
    tray.build(app)?;
    Ok(TrayMenu {
        menu,
        microphone,
        sound,
        leave,
        voice_separator,
        speaking_icon: crate::app_icon::speaking_image(),
        state: Mutex::new(TrayVoiceState::default()),
    })
}

pub(crate) fn show_window(app: &AppHandle) {
    if let Some(window) = app.get_window(SHELL) {
        #[cfg(windows)]
        let was_hidden = window.is_visible().is_ok_and(|visible| !visible);
        let _ = window.show();
        let _ = window.unminimize();
        #[cfg(windows)]
        if was_hidden {
            set_webview_visibility(&window, true);
        }
        let _ = window.set_focus();
    }
}

#[cfg(windows)]
fn set_webview_visibility(window: &Window, visible: bool) {
    // WebView2 tracks its own visibility independently of the parent window.
    for webview in window.webviews() {
        let _ = if visible {
            webview.show()
        } else {
            webview.hide()
        };
    }
}

fn install_shortcut_plugin(app: &AppHandle) -> bool {
    #[cfg(target_os = "linux")]
    if std::env::var("XDG_SESSION_TYPE").is_ok_and(|value| value.eq_ignore_ascii_case("wayland"))
        || std::env::var_os("WAYLAND_DISPLAY").is_some_and(|value| !value.is_empty())
    {
        return false;
    }
    let plugin = tauri_plugin_global_shortcut::Builder::new()
        .with_handler(|app, shortcut, event| {
            if event.state() != ShortcutState::Pressed {
                return;
            }
            let Some(background) = app.try_state::<Background>() else {
                return;
            };
            let action = background.shortcuts.lock().ok().and_then(|registered| {
                if registered.mute.as_ref().is_some_and(|(_, s)| s == shortcut) {
                    Some(TOGGLE_MICROPHONE_EVENT)
                } else if registered
                    .deafen
                    .as_ref()
                    .is_some_and(|(_, s)| s == shortcut)
                {
                    Some(TOGGLE_DEAFEN_EVENT)
                } else {
                    None
                }
            });
            if let Some(event_name) = action {
                emit_voice_action(app, event_name);
            }
        })
        .build();
    match app.plugin(plugin) {
        Ok(()) => true,
        Err(error) => {
            eprintln!("Глобальные хоткеи недоступны: {error}");
            false
        }
    }
}

fn register_one(app: &AppHandle, spec: &str) -> Option<(String, Shortcut)> {
    let shortcut = parse_shortcut(spec)?;
    match app.global_shortcut().register(shortcut) {
        Ok(()) => Some((spec.to_owned(), shortcut)),
        Err(error) => {
            eprintln!("Не удалось зарегистрировать хоткей {spec}: {error}");
            None
        }
    }
}

fn parse_shortcut(spec: &str) -> Option<Shortcut> {
    let mut modifiers = Modifiers::empty();
    let mut key: Option<Code> = None;
    for part in spec.split('+').map(str::trim).filter(|p| !p.is_empty()) {
        match part {
            "Ctrl" | "Control" => modifiers |= Modifiers::CONTROL,
            "Shift" => modifiers |= Modifiers::SHIFT,
            "Alt" => modifiers |= Modifiers::ALT,
            "Meta" | "Super" | "Cmd" => modifiers |= Modifiers::SUPER,
            other => {
                if key.is_some() {
                    return None;
                }
                key = parse_code(other);
                key?;
            }
        }
    }
    let code = key?;
    let mods = if modifiers.is_empty() {
        None
    } else {
        Some(modifiers)
    };
    Some(Shortcut::new(mods, code))
}

fn parse_code(code: &str) -> Option<Code> {
    Some(match code {
        "KeyA" => Code::KeyA,
        "KeyB" => Code::KeyB,
        "KeyC" => Code::KeyC,
        "KeyD" => Code::KeyD,
        "KeyE" => Code::KeyE,
        "KeyF" => Code::KeyF,
        "KeyG" => Code::KeyG,
        "KeyH" => Code::KeyH,
        "KeyI" => Code::KeyI,
        "KeyJ" => Code::KeyJ,
        "KeyK" => Code::KeyK,
        "KeyL" => Code::KeyL,
        "KeyM" => Code::KeyM,
        "KeyN" => Code::KeyN,
        "KeyO" => Code::KeyO,
        "KeyP" => Code::KeyP,
        "KeyQ" => Code::KeyQ,
        "KeyR" => Code::KeyR,
        "KeyS" => Code::KeyS,
        "KeyT" => Code::KeyT,
        "KeyU" => Code::KeyU,
        "KeyV" => Code::KeyV,
        "KeyW" => Code::KeyW,
        "KeyX" => Code::KeyX,
        "KeyY" => Code::KeyY,
        "KeyZ" => Code::KeyZ,
        "Digit0" => Code::Digit0,
        "Digit1" => Code::Digit1,
        "Digit2" => Code::Digit2,
        "Digit3" => Code::Digit3,
        "Digit4" => Code::Digit4,
        "Digit5" => Code::Digit5,
        "Digit6" => Code::Digit6,
        "Digit7" => Code::Digit7,
        "Digit8" => Code::Digit8,
        "Digit9" => Code::Digit9,
        "F1" => Code::F1,
        "F2" => Code::F2,
        "F3" => Code::F3,
        "F4" => Code::F4,
        "F5" => Code::F5,
        "F6" => Code::F6,
        "F7" => Code::F7,
        "F8" => Code::F8,
        "F9" => Code::F9,
        "F10" => Code::F10,
        "F11" => Code::F11,
        "F12" => Code::F12,
        "F13" => Code::F13,
        "F14" => Code::F14,
        "F15" => Code::F15,
        "F16" => Code::F16,
        "F17" => Code::F17,
        "F18" => Code::F18,
        "F19" => Code::F19,
        "F20" => Code::F20,
        "F21" => Code::F21,
        "F22" => Code::F22,
        "F23" => Code::F23,
        "F24" => Code::F24,
        "Numpad0" => Code::Numpad0,
        "Numpad1" => Code::Numpad1,
        "Numpad2" => Code::Numpad2,
        "Numpad3" => Code::Numpad3,
        "Numpad4" => Code::Numpad4,
        "Numpad5" => Code::Numpad5,
        "Numpad6" => Code::Numpad6,
        "Numpad7" => Code::Numpad7,
        "Numpad8" => Code::Numpad8,
        "Numpad9" => Code::Numpad9,
        "NumpadAdd" => Code::NumpadAdd,
        "NumpadSubtract" => Code::NumpadSubtract,
        "NumpadMultiply" => Code::NumpadMultiply,
        "NumpadDivide" => Code::NumpadDivide,
        "NumpadDecimal" => Code::NumpadDecimal,
        "Space" => Code::Space,
        "Backquote" => Code::Backquote,
        "Minus" => Code::Minus,
        "Equal" => Code::Equal,
        "BracketLeft" => Code::BracketLeft,
        "BracketRight" => Code::BracketRight,
        "Backslash" => Code::Backslash,
        "Semicolon" => Code::Semicolon,
        "Quote" => Code::Quote,
        "Comma" => Code::Comma,
        "Period" => Code::Period,
        "Slash" => Code::Slash,
        "Insert" => Code::Insert,
        "Delete" => Code::Delete,
        "Home" => Code::Home,
        "End" => Code::End,
        "PageUp" => Code::PageUp,
        "PageDown" => Code::PageDown,
        "ArrowUp" => Code::ArrowUp,
        "ArrowDown" => Code::ArrowDown,
        "ArrowLeft" => Code::ArrowLeft,
        "ArrowRight" => Code::ArrowRight,
        "Pause" => Code::Pause,
        "ScrollLock" => Code::ScrollLock,
        _ => return None,
    })
}

fn emit_voice_action(app: &AppHandle, event: &str) {
    if app.get_webview(MAIN).is_some() {
        let _ = app.emit_to(EventTarget::webview(MAIN), event, ());
    }
}

pub(crate) fn window_event(window: &Window, event: &WindowEvent) {
    if window.label() != SHELL {
        return;
    }
    match event {
        WindowEvent::Moved(_) | WindowEvent::Resized(_) => crate::window_placement::record(window),
        WindowEvent::CloseRequested { api, .. } => {
            crate::window_placement::save(window);
            if window.try_state::<Background>().is_some_and(|background| {
                background.tray.is_some()
                    && background
                        .close_to_tray
                        .lock()
                        .is_ok_and(|enabled| *enabled)
            }) && window.hide().is_ok()
            {
                #[cfg(windows)]
                set_webview_visibility(window, false);
                api.prevent_close();
            }
        }
        WindowEvent::Destroyed => {
            #[cfg(windows)]
            crate::desktop::stop_screen_share_all(window.app_handle());
        }
        _ => {}
    }
}

#[tauri::command]
pub(crate) fn background_info(background: State<'_, Background>) -> BackgroundInfo {
    let (mute_shortcut, deafen_shortcut) = background
        .shortcuts
        .lock()
        .map(|registered| {
            (
                registered.mute.as_ref().map(|(spec, _)| spec.clone()),
                registered.deafen.as_ref().map(|(spec, _)| spec.clone()),
            )
        })
        .unwrap_or((None, None));
    BackgroundInfo {
        tray_available: background.tray.is_some(),
        close_to_tray: background
            .close_to_tray
            .lock()
            .is_ok_and(|enabled| *enabled),
        global_shortcuts_available: background.global_shortcuts_available,
        mute_shortcut,
        deafen_shortcut,
    }
}

#[tauri::command]
pub(crate) fn set_voice_shortcuts(
    app: AppHandle,
    shortcuts: VoiceShortcuts,
    background: State<'_, Background>,
) -> Result<VoiceShortcuts, NativeError> {
    if !background.global_shortcuts_available {
        return Ok(VoiceShortcuts {
            mute: None,
            deafen: None,
        });
    }
    let mut registered = background
        .shortcuts
        .lock()
        .map_err(|_| NativeError::LocalSettings)?;
    if let Some((_, previous)) = registered.mute.take() {
        let _ = app.global_shortcut().unregister(previous);
    }
    if let Some((_, previous)) = registered.deafen.take() {
        let _ = app.global_shortcut().unregister(previous);
    }
    registered.mute = shortcuts
        .mute
        .as_deref()
        .and_then(|spec| register_one(&app, spec));
    registered.deafen = shortcuts
        .deafen
        .as_deref()
        .filter(|spec| registered.mute.as_ref().is_none_or(|(m, _)| m != spec))
        .and_then(|spec| register_one(&app, spec));
    Ok(VoiceShortcuts {
        mute: registered.mute.as_ref().map(|(spec, _)| spec.clone()),
        deafen: registered.deafen.as_ref().map(|(spec, _)| spec.clone()),
    })
}

#[tauri::command]
pub(crate) fn set_close_to_tray(
    enabled: bool,
    background: State<'_, Background>,
) -> Result<(), NativeError> {
    let mut current = background
        .close_to_tray
        .lock()
        .map_err(|_| NativeError::LocalSettings)?;
    profile::save_json(&background.close_to_tray_path, &enabled)?;
    *current = enabled;
    Ok(())
}

#[tauri::command]
pub(crate) fn set_tray_voice(
    state: Option<TrayVoice>,
    app: AppHandle,
    background: State<'_, Background>,
) -> Result<(), NativeError> {
    if let Some(tray) = &background.tray {
        tray.set_voice(&app, state)
            .map_err(|_| NativeError::Window)?;
    }
    Ok(())
}

pub(crate) fn is_tray_speaking(app: &AppHandle) -> bool {
    app.try_state::<Background>()
        .and_then(|background| background.tray.as_ref().map(TrayMenu::is_speaking))
        .unwrap_or(false)
}

pub(crate) fn clear_tray_voice(app: &AppHandle) {
    if let Some(background) = app.try_state::<Background>() {
        let _ = set_tray_voice(None, app.clone(), background);
    }
}

#[tauri::command]
pub(crate) fn notify_chat_message(
    window: Window,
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
        .title("xeoncraft")
        .body(body)
        .show()
        .map_err(|_| NativeError::Notification)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_valid_voice_shortcut_specs() {
        assert_eq!(
            parse_shortcut("Ctrl+Shift+KeyM"),
            Some(Shortcut::new(
                Some(Modifiers::CONTROL | Modifiers::SHIFT),
                Code::KeyM
            ))
        );
        assert_eq!(
            parse_shortcut("Meta+Alt+Digit1"),
            Some(Shortcut::new(
                Some(Modifiers::SUPER | Modifiers::ALT),
                Code::Digit1
            ))
        );
        assert_eq!(parse_shortcut("F9"), Some(Shortcut::new(None, Code::F9)));
        assert_eq!(parse_shortcut("Ctrl+Shift"), None);
        assert_eq!(parse_shortcut("KeyA+KeyB"), None);
        assert_eq!(parse_shortcut("UnknownKey"), None);
    }

    #[test]
    fn suppresses_tray_speaking_when_absent_muted_or_deafened() {
        assert!(!effective_tray_speaking(None));
        assert!(!effective_tray_speaking(Some(&TrayVoice {
            muted: false,
            deafened: false,
            speaking: false,
        })));
        assert!(effective_tray_speaking(Some(&TrayVoice {
            muted: false,
            deafened: false,
            speaking: true,
        })));
        assert!(!effective_tray_speaking(Some(&TrayVoice {
            muted: true,
            deafened: false,
            speaking: true,
        })));
        assert!(!effective_tray_speaking(Some(&TrayVoice {
            muted: false,
            deafened: true,
            speaking: true,
        })));
    }
}
