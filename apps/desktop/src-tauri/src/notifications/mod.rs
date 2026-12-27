#[cfg(windows)]
mod win32;

use protocol::native::{
    ChatNotificationPayload, NativeError, NotificationCategory, NotificationMode,
    NotificationPosition,
};
use tauri::{AppHandle, Manager, State, Window};
use tauri_plugin_notification::NotificationExt;

pub(crate) const MIN_WIDTH: u16 = 280;
pub(crate) const MAX_WIDTH: u16 = 420;
pub(crate) const MIN_OPACITY: u8 = 65;
pub(crate) const MAX_OPACITY: u8 = 100;
pub(crate) const MIN_DURATION_MS: u32 = 3_000;
pub(crate) const MAX_DURATION_MS: u32 = 15_000;
pub(crate) const MIN_MAX_VISIBLE: u8 = 1;
pub(crate) const MAX_MAX_VISIBLE: u8 = 5;
#[cfg(windows)]
pub(crate) const MAX_AVATAR_PNG_BYTES: usize = 32 * 1024;
#[cfg(windows)]
pub(crate) const MAX_AVATAR_DIMENSION: u32 = 64;
#[cfg(windows)]
pub(crate) const MAX_AVATAR_BASE64_LEN: usize = 45_000;

const MAX_AUTHOR_CHARS: usize = 64;
const MAX_CHANNEL_CHARS: usize = 80;
const MAX_BODY_CHARS: usize = 320;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct FormattedNotification {
    pub(crate) author_name: String,
    pub(crate) channel_name: String,
    pub(crate) badge: Option<&'static str>,
    pub(crate) body: String,
    pub(crate) system_title: String,
    pub(crate) system_body: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct WorkArea {
    pub(crate) left: i32,
    pub(crate) top: i32,
    pub(crate) right: i32,
    pub(crate) bottom: i32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct CardRect {
    pub(crate) x: i32,
    pub(crate) y: i32,
    pub(crate) width: i32,
    pub(crate) height: i32,
}

pub(crate) fn sanitize_single_line(input: &str, max_chars: usize) -> String {
    let mut out = String::new();
    let mut pending_space = false;
    let mut count = 0usize;
    for ch in input.chars() {
        if ch.is_control() || ch.is_whitespace() {
            if !out.is_empty() {
                pending_space = true;
            }
            continue;
        }
        if pending_space {
            if count + 1 >= max_chars {
                break;
            }
            out.push(' ');
            count += 1;
            pending_space = false;
        }
        if count >= max_chars {
            break;
        }
        out.push(ch);
        count += 1;
    }
    out
}

pub(crate) fn sanitize_body(input: &str, max_chars: usize) -> String {
    sanitize_single_line(input, max_chars)
}

pub(crate) fn format_notification(payload: &ChatNotificationPayload) -> FormattedNotification {
    let author_name = {
        let cleaned = sanitize_single_line(&payload.author_name, MAX_AUTHOR_CHARS);
        if cleaned.is_empty() {
            "Участник".to_owned()
        } else {
            cleaned
        }
    };
    let channel_name = {
        let cleaned = sanitize_single_line(&payload.channel_name, MAX_CHANNEL_CHARS);
        if cleaned.is_empty() {
            "канал".to_owned()
        } else {
            cleaned
        }
    };
    let badge = match payload.category {
        NotificationCategory::Message => None,
        NotificationCategory::Mention => Some("Упоминание"),
        NotificationCategory::Reply => Some("Ответ"),
    };

    if payload.private_mode {
        let neutral = match payload.category {
            NotificationCategory::Mention => format!("Вас упомянули в канале «{channel_name}»"),
            NotificationCategory::Reply => {
                format!("Ответ на ваше сообщение в канале «{channel_name}»")
            }
            NotificationCategory::Message => format!("Новое сообщение в канале «{channel_name}»"),
        };
        return FormattedNotification {
            author_name,
            channel_name,
            badge,
            body: neutral.clone(),
            system_title: "xeoncraft".to_owned(),
            system_body: neutral,
        };
    }

    let clean_body = sanitize_body(&payload.body, MAX_BODY_CHARS);
    let image_count = payload.image_count.unwrap_or(0);
    let image_label = match image_count {
        0 => None,
        1 => Some("Изображение".to_owned()),
        n => Some(format!("Изображений: {n}")),
    };
    let body = match (clean_body.is_empty(), image_label) {
        (true, Some(label)) => label,
        (false, Some(label)) => format!("{clean_body} · {label}"),
        (false, None) => clean_body,
        (true, None) => format!("Новое сообщение в канале «{channel_name}»"),
    };
    let system_title = match badge {
        Some(tag) => format!("{author_name} · #{channel_name} ({tag})"),
        None => format!("{author_name} · #{channel_name}"),
    };
    FormattedNotification {
        author_name,
        channel_name,
        badge,
        system_body: body.clone(),
        body,
        system_title,
    }
}

/// Computes notification card positions inside `work`.
///
/// `card_sizes` is ordered from the anchor corner outward: index `0` is closest
/// to the selected corner (the newest notification) and later entries stack
/// vertically toward the middle of the screen.
pub(crate) fn compute_stack_rects(
    work: WorkArea,
    position: NotificationPosition,
    card_sizes: &[(i32, i32)],
    edge_margin: i32,
    gap: i32,
) -> Vec<CardRect> {
    let margin = edge_margin.max(0);
    let spacing = gap.max(0);
    let work_w = (work.right - work.left).max(1);
    let work_h = (work.bottom - work.top).max(1);

    let align_right = matches!(
        position,
        NotificationPosition::BottomRight | NotificationPosition::TopRight
    );
    let stack_up = matches!(
        position,
        NotificationPosition::BottomRight | NotificationPosition::BottomLeft
    );

    let mut rects = Vec::with_capacity(card_sizes.len());
    let mut cursor_y = if stack_up {
        work.bottom - margin
    } else {
        work.top + margin
    };

    for &(raw_w, raw_h) in card_sizes {
        let width = raw_w.max(1).min(work_w);
        let height = raw_h.max(1).min(work_h);
        let raw_x = if align_right {
            work.right - margin - width
        } else {
            work.left + margin
        };
        let x = raw_x.clamp(work.left, (work.right - width).max(work.left));

        let raw_y = if stack_up {
            cursor_y - height
        } else {
            cursor_y
        };
        let y = raw_y.clamp(work.top, (work.bottom - height).max(work.top));
        rects.push(CardRect {
            x,
            y,
            width,
            height,
        });

        cursor_y = if stack_up {
            raw_y - spacing
        } else {
            raw_y + height + spacing
        };
    }
    rects
}

pub(crate) fn eviction_count(active_count: usize, max_visible: u8) -> usize {
    let limit = usize::from(max_visible.clamp(MIN_MAX_VISIBLE, MAX_MAX_VISIBLE));
    active_count.saturating_sub(limit)
}

#[cfg(windows)]
fn decode_avatar_png(raw_base64: Option<&str>) -> Option<win32::DecodedAvatar> {
    use base64::Engine as _;
    let encoded = raw_base64?.trim();
    if encoded.is_empty() || encoded.len() > MAX_AVATAR_BASE64_LEN {
        return None;
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .ok()?;
    if bytes.is_empty() || bytes.len() > MAX_AVATAR_PNG_BYTES {
        return None;
    }
    let decoded = image::load_from_memory_with_format(&bytes, image::ImageFormat::Png).ok()?;
    let width = decoded.width();
    let height = decoded.height();
    if width == 0 || height == 0 || width > MAX_AVATAR_DIMENSION || height > MAX_AVATAR_DIMENSION {
        return None;
    }
    let rgba = decoded.into_rgba8();
    Some(win32::DecodedAvatar {
        width,
        height,
        rgba: rgba.into_raw(),
    })
}

fn show_system_notification(
    app: &AppHandle,
    formatted: &FormattedNotification,
) -> Result<(), NativeError> {
    app.notification()
        .builder()
        .title(&formatted.system_title)
        .body(&formatted.system_body)
        .show()
        .map_err(|_| NativeError::Notification)
}

pub(crate) struct NotificationManager {
    app: AppHandle,
    #[cfg(windows)]
    win32: std::sync::Mutex<Option<win32::Win32Host>>,
}

impl NotificationManager {
    pub(crate) fn new(app: AppHandle) -> Self {
        Self {
            app,
            #[cfg(windows)]
            win32: std::sync::Mutex::new(None),
        }
    }

    pub(crate) fn show(
        &self,
        window: &Window,
        payload: ChatNotificationPayload,
    ) -> Result<(), NativeError> {
        if !payload.force {
            let visible = window.is_visible().map_err(|_| NativeError::Window)?;
            let minimized = window.is_minimized().map_err(|_| NativeError::Window)?;
            let focused = window.is_focused().map_err(|_| NativeError::Window)?;
            if visible && !minimized && focused && !payload.allow_when_focused {
                return Ok(());
            }
        }

        let formatted = format_notification(&payload);
        if payload.presentation.mode == NotificationMode::System {
            self.dismiss_all();
            return show_system_notification(&self.app, &formatted);
        }

        #[cfg(windows)]
        {
            let shell_hwnd = window.hwnd().ok().map(|hwnd| hwnd.0 as isize).unwrap_or(0);
            let avatar = if payload.presentation.theme.show_avatar && !payload.private_mode {
                decode_avatar_png(payload.avatar_png_base64.as_deref())
            } else {
                None
            };
            let request = win32::ShowRequest {
                channel_id: payload.channel_id,
                message_id: payload.message_id,
                author_id: payload.author_id,
                category: payload.category,
                formatted: formatted.clone(),
                position: payload.presentation.position,
                monitor: payload.presentation.monitor,
                duration_ms: payload
                    .presentation
                    .duration_ms
                    .clamp(MIN_DURATION_MS, MAX_DURATION_MS),
                max_visible: payload
                    .presentation
                    .max_visible
                    .clamp(MIN_MAX_VISIBLE, MAX_MAX_VISIBLE),
                theme: payload.presentation.theme,
                avatar,
                shell_hwnd,
            };
            let result = {
                let mut guard = self.win32.lock().unwrap_or_else(|err| err.into_inner());
                if guard.is_none() {
                    *guard = win32::Win32Host::start(self.app.clone()).ok();
                }
                match guard.as_ref() {
                    Some(host) => host.show(request),
                    None => Err(()),
                }
            };
            if result.is_ok() {
                return Ok(());
            }
            show_system_notification(&self.app, &formatted)
        }

        #[cfg(not(windows))]
        {
            show_system_notification(&self.app, &formatted)
        }
    }

    pub(crate) fn dismiss_all(&self) {
        #[cfg(windows)]
        {
            let guard = self.win32.lock().unwrap_or_else(|err| err.into_inner());
            if let Some(host) = guard.as_ref() {
                host.dismiss_all();
            }
        }
    }

    pub(crate) fn shutdown(&self) {
        #[cfg(windows)]
        {
            let host = self
                .win32
                .lock()
                .unwrap_or_else(|err| err.into_inner())
                .take();
            if let Some(host) = host {
                host.shutdown();
            }
        }
    }
}

pub(crate) fn dismiss_all(app: &AppHandle) {
    if let Some(manager) = app.try_state::<NotificationManager>() {
        manager.dismiss_all();
    }
}

pub(crate) fn shutdown(app: &AppHandle) {
    if let Some(manager) = app.try_state::<NotificationManager>() {
        manager.shutdown();
    }
}

#[tauri::command]
pub(crate) fn notify_chat_message(
    window: Window,
    payload: ChatNotificationPayload,
    notifications: State<'_, NotificationManager>,
) -> Result<(), NativeError> {
    notifications.show(&window, payload)
}

#[tauri::command]
pub(crate) fn dismiss_notifications(
    notifications: State<'_, NotificationManager>,
) -> Result<(), NativeError> {
    notifications.dismiss_all();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use protocol::native::{
        NotificationAnimation, NotificationAvatarShape, NotificationLayout, NotificationMonitor,
        NotificationPresentation, NotificationTheme,
    };

    fn sample_payload(
        category: NotificationCategory,
        body: &str,
        private_mode: bool,
        image_count: Option<u8>,
    ) -> ChatNotificationPayload {
        ChatNotificationPayload {
            channel_id: "ch-1".into(),
            message_id: Some("m-1".into()),
            channel_name: "общий\nканал".into(),
            author_id: "u-1".into(),
            author_name: "Лена\tИванова".into(),
            body: body.into(),
            category,
            private_mode,
            image_count,
            avatar_png_base64: None,
            allow_when_focused: false,
            force: false,
            presentation: NotificationPresentation {
                mode: NotificationMode::Custom,
                position: NotificationPosition::BottomRight,
                monitor: NotificationMonitor::Primary,
                duration_ms: 5000,
                max_visible: 3,
                theme: NotificationTheme {
                    dark: true,
                    bg: "#141916".into(),
                    surface: "#1b241e".into(),
                    raised: "#202a22".into(),
                    border: "#2b352d".into(),
                    accent: "#d0f789".into(),
                    warning: "#e8bd6b".into(),
                    ink: "#172112".into(),
                    text: "#f2f5ef".into(),
                    body: "#d4dfd4".into(),
                    muted: "#a5b0a5".into(),
                    dim: "#95a599".into(),
                    font_family: "golos".into(),
                    radius_card: 12,
                    radius_control: 8,
                    radius_badge: 6,
                    avatar_shape: NotificationAvatarShape::Rounded,
                    layout: NotificationLayout::Standard,
                    width: 340,
                    opacity: 95,
                    accent_bar: true,
                    highlight_mentions: true,
                    show_avatar: true,
                    show_progress: true,
                    animation: NotificationAnimation::Slide,
                    reduced_motion: false,
                },
            },
        }
    }

    #[test]
    fn sanitizes_control_chars_and_collapses_whitespace() {
        assert_eq!(
            sanitize_body("Привет,\r\n  мир!\t\u{0007}Как   дела?", 64),
            "Привет, мир! Как дела?"
        );
        assert_eq!(sanitize_single_line("АБВГДЕЖ", 4), "АБВГ");
    }

    #[test]
    fn formats_private_notifications_without_leaking_body_or_images() {
        let mention = format_notification(&sample_payload(
            NotificationCategory::Mention,
            "секретный текст",
            true,
            Some(3),
        ));
        assert_eq!(mention.system_title, "xeoncraft");
        assert_eq!(mention.body, "Вас упомянули в канале «общий канал»");
        assert_eq!(mention.badge, Some("Упоминание"));
        assert!(!mention.body.contains("секретный"));
        assert!(!mention.body.contains("Изображ"));

        let reply = format_notification(&sample_payload(
            NotificationCategory::Reply,
            "секретный ответ",
            true,
            Some(1),
        ));
        assert_eq!(reply.body, "Ответ на ваше сообщение в канале «общий канал»");
        assert_eq!(reply.badge, Some("Ответ"));

        let msg = format_notification(&sample_payload(
            NotificationCategory::Message,
            "секрет",
            true,
            None,
        ));
        assert_eq!(msg.body, "Новое сообщение в канале «общий канал»");
        assert_eq!(msg.badge, None);
    }

    #[test]
    fn formats_public_notifications_with_images_and_text() {
        let only_one_img = format_notification(&sample_payload(
            NotificationCategory::Message,
            "   \n  ",
            false,
            Some(1),
        ));
        assert_eq!(only_one_img.body, "Изображение");
        assert_eq!(only_one_img.system_title, "Лена Иванова · #общий канал");

        let only_many_img = format_notification(&sample_payload(
            NotificationCategory::Message,
            "",
            false,
            Some(4),
        ));
        assert_eq!(only_many_img.body, "Изображений: 4");

        let text_and_img = format_notification(&sample_payload(
            NotificationCategory::Mention,
            "Смотри\nсюда",
            false,
            Some(2),
        ));
        assert_eq!(text_and_img.body, "Смотри сюда · Изображений: 2");
        assert_eq!(
            text_and_img.system_title,
            "Лена Иванова · #общий канал (Упоминание)"
        );

        let text_only = format_notification(&sample_payload(
            NotificationCategory::Reply,
            "Ок!",
            false,
            None,
        ));
        assert_eq!(text_only.body, "Ок!");
        assert_eq!(
            text_only.system_title,
            "Лена Иванова · #общий канал (Ответ)"
        );
    }

    #[test]
    fn computes_stack_rects_for_all_four_corners_respecting_work_area() {
        let work = WorkArea {
            left: 100,
            top: 40,
            right: 1100,
            bottom: 840,
        };
        let sizes = [(300, 90), (300, 70)];

        let br = compute_stack_rects(work, NotificationPosition::BottomRight, &sizes, 16, 10);
        assert_eq!(
            br,
            vec![
                CardRect {
                    x: 784,
                    y: 734,
                    width: 300,
                    height: 90,
                },
                CardRect {
                    x: 784,
                    y: 654,
                    width: 300,
                    height: 70,
                },
            ]
        );

        let bl = compute_stack_rects(work, NotificationPosition::BottomLeft, &sizes, 16, 10);
        assert_eq!(
            bl,
            vec![
                CardRect {
                    x: 116,
                    y: 734,
                    width: 300,
                    height: 90,
                },
                CardRect {
                    x: 116,
                    y: 654,
                    width: 300,
                    height: 70,
                },
            ]
        );

        let tr = compute_stack_rects(work, NotificationPosition::TopRight, &sizes, 16, 10);
        assert_eq!(
            tr,
            vec![
                CardRect {
                    x: 784,
                    y: 56,
                    width: 300,
                    height: 90,
                },
                CardRect {
                    x: 784,
                    y: 156,
                    width: 300,
                    height: 70,
                },
            ]
        );

        let tl = compute_stack_rects(work, NotificationPosition::TopLeft, &sizes, 16, 10);
        assert_eq!(
            tl,
            vec![
                CardRect {
                    x: 116,
                    y: 56,
                    width: 300,
                    height: 90,
                },
                CardRect {
                    x: 116,
                    y: 156,
                    width: 300,
                    height: 70,
                },
            ]
        );
    }

    #[test]
    fn computes_eviction_counts_within_bounds() {
        assert_eq!(eviction_count(2, 3), 0);
        assert_eq!(eviction_count(3, 3), 0);
        assert_eq!(eviction_count(4, 3), 1);
        assert_eq!(eviction_count(5, 1), 4);
        assert_eq!(eviction_count(3, 0), 2);
        assert_eq!(eviction_count(6, 99), 1);
    }
}
