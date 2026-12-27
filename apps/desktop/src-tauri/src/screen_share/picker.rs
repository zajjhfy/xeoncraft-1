use super::{CAPTURE_ERROR, PickerPreferences, ScreenSharePreset, Selection, Source};
use protocol::native::ScreenSharePickerTheme;
use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    mem::size_of,
    ptr::null_mut,
    sync::OnceLock,
};
use tokio::sync::watch;
use windows_capture::{monitor::Monitor, window::Window};
use windows_sys::Win32::{
    Devices::Display::{
        DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME, DISPLAYCONFIG_DEVICE_INFO_GET_TARGET_NAME,
        DISPLAYCONFIG_DEVICE_INFO_HEADER, DISPLAYCONFIG_MODE_INFO, DISPLAYCONFIG_PATH_INFO,
        DISPLAYCONFIG_SOURCE_DEVICE_NAME, DISPLAYCONFIG_TARGET_DEVICE_NAME,
        DisplayConfigGetDeviceInfo, GetDisplayConfigBufferSizes, QDC_ONLY_ACTIVE_PATHS,
        QueryDisplayConfig,
    },
    Foundation::{
        ERROR_INSUFFICIENT_BUFFER, ERROR_SUCCESS, HANDLE, HWND, LPARAM, LRESULT, RECT, WPARAM,
    },
    Graphics::{Dwm::*, Gdi::*},
    System::LibraryLoader::GetModuleHandleW,
    UI::{
        Controls::WM_MOUSELEAVE,
        HiDpi::{AdjustWindowRectExForDpi, GetDpiForWindow},
        Input::KeyboardAndMouse::{
            EnableWindow, IsWindowEnabled, ReleaseCapture, SetCapture, SetFocus, TME_LEAVE,
            TRACKMOUSEEVENT, TrackMouseEvent, VK_DOWN, VK_ESCAPE, VK_LEFT, VK_RETURN, VK_RIGHT,
            VK_SPACE, VK_TAB, VK_UP,
        },
        WindowsAndMessaging::*,
    },
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Color {
    r: u8,
    g: u8,
    b: u8,
}

const fn clamp_u8(v: i16) -> u8 {
    if v < 0 {
        0
    } else if v > 255 {
        255
    } else {
        v as u8
    }
}

impl Color {
    const fn new(r: u8, g: u8, b: u8) -> Self {
        Self { r, g, b }
    }

    const fn colorref(self) -> u32 {
        (self.r as u32) | ((self.g as u32) << 8) | ((self.b as u32) << 16)
    }

    const fn bgra(self) -> u32 {
        (self.b as u32) | ((self.g as u32) << 8) | ((self.r as u32) << 16)
    }

    const fn brighten(self, delta: i16) -> Self {
        Self {
            r: clamp_u8(self.r as i16 + delta),
            g: clamp_u8(self.g as i16 + delta),
            b: clamp_u8(self.b as i16 + delta),
        }
    }

    fn parse_hex(raw: &str) -> Option<Self> {
        let trimmed = raw.trim();
        let hex = trimmed.strip_prefix('#').unwrap_or(trimmed);
        if hex.len() != 6 || !hex.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return None;
        }
        let r = u8::from_str_radix(&hex[0..2], 16).ok()?;
        let g = u8::from_str_radix(&hex[2..4], 16).ok()?;
        let b = u8::from_str_radix(&hex[4..6], 16).ok()?;
        Some(Self::new(r, g, b))
    }

    fn blend(dst: u32, src: Self, alpha: f32) -> u32 {
        let a = alpha.clamp(0.0, 1.0);
        if a <= 0.0 {
            return dst;
        }
        if a >= 1.0 {
            return src.bgra();
        }
        let inv = 1.0 - a;
        let dr = ((dst >> 16) & 0xFF) as f32;
        let dg = ((dst >> 8) & 0xFF) as f32;
        let db = (dst & 0xFF) as f32;
        let r = (dr * inv + f32::from(src.r) * a + 0.5) as u32;
        let g = (dg * inv + f32::from(src.g) * a + 0.5) as u32;
        let b = (db * inv + f32::from(src.b) * a + 0.5) as u32;
        b.min(255) | (g.min(255) << 8) | (r.min(255) << 16)
    }
}

// Default design system tokens matching apps/desktop/ui/src/style.css.
const DEFAULT_BG: Color = Color::new(20, 25, 22); // --server-bg #141916
const DEFAULT_BAR: Color = Color::new(22, 29, 24); // --server-bar #161d18
const DEFAULT_SIDEBAR: Color = Color::new(16, 21, 18); // --server-sidebar #101512
const DEFAULT_SURFACE: Color = Color::new(27, 36, 30); // --server-surface #1b241e
const DEFAULT_RAISED: Color = Color::new(32, 42, 34); // --server-raised #202a22
const DEFAULT_BORDER: Color = Color::new(43, 53, 45); // --server-border #2b352d
const DEFAULT_SELECTED: Color = Color::new(40, 55, 33); // --server-selected #283721
const DEFAULT_SELECTED_BORDER: Color = Color::new(58, 82, 50); // --server-selected-border #3a5232
const DEFAULT_ACCENT: Color = Color::new(208, 247, 137); // --server-accent #d0f789
const DEFAULT_INK: Color = Color::new(23, 33, 18); // --server-ink #172112
const DEFAULT_TEXT: Color = Color::new(242, 245, 239); // --server-text #f2f5ef
const DEFAULT_BODY: Color = Color::new(212, 223, 212); // --server-body #d4dfd4
const DEFAULT_MUTED: Color = Color::new(165, 176, 165); // --server-muted #a5b0a5
const DEFAULT_DIM: Color = Color::new(149, 165, 153); // --server-dim #95a599

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum PickerFontFamily {
    Golos,
    System,
    Mono,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct PickerTheme {
    dark: bool,
    bg: Color,
    bar: Color,
    sidebar: Color,
    surface: Color,
    raised: Color,
    border: Color,
    selected: Color,
    selected_border: Color,
    accent: Color,
    accent_hover: Color,
    ink: Color,
    text: Color,
    body: Color,
    muted: Color,
    dim: Color,
    radius_control: i32,
    radius_panel: i32,
    radius_card: i32,
    font_family: PickerFontFamily,
}

impl Default for PickerTheme {
    fn default() -> Self {
        Self {
            dark: true,
            bg: DEFAULT_BG,
            bar: DEFAULT_BAR,
            sidebar: DEFAULT_SIDEBAR,
            surface: DEFAULT_SURFACE,
            raised: DEFAULT_RAISED,
            border: DEFAULT_BORDER,
            selected: DEFAULT_SELECTED,
            selected_border: DEFAULT_SELECTED_BORDER,
            accent: DEFAULT_ACCENT,
            accent_hover: DEFAULT_ACCENT.brighten(10),
            ink: DEFAULT_INK,
            text: DEFAULT_TEXT,
            body: DEFAULT_BODY,
            muted: DEFAULT_MUTED,
            dim: DEFAULT_DIM,
            radius_control: 8,
            radius_panel: 11,
            radius_card: 12,
            font_family: PickerFontFamily::Golos,
        }
    }
}

impl PickerTheme {
    pub(super) fn from_dto(dto: Option<ScreenSharePickerTheme>) -> Self {
        let default = Self::default();
        let Some(dto) = dto else {
            return default;
        };
        let font_family = match dto.font_family.as_str() {
            "golos" => PickerFontFamily::Golos,
            "jetbrains-mono" => PickerFontFamily::Mono,
            "system" | "inter" | "nunito" => PickerFontFamily::System,
            _ => PickerFontFamily::Golos,
        };
        Self {
            dark: dto.dark,
            bg: Color::parse_hex(&dto.bg).unwrap_or(default.bg),
            bar: Color::parse_hex(&dto.bar).unwrap_or(default.bar),
            sidebar: Color::parse_hex(&dto.sidebar).unwrap_or(default.sidebar),
            surface: Color::parse_hex(&dto.surface).unwrap_or(default.surface),
            raised: Color::parse_hex(&dto.raised).unwrap_or(default.raised),
            border: Color::parse_hex(&dto.border).unwrap_or(default.border),
            selected: Color::parse_hex(&dto.selected).unwrap_or(default.selected),
            selected_border: Color::parse_hex(&dto.selected_border)
                .unwrap_or(default.selected_border),
            accent: Color::parse_hex(&dto.accent).unwrap_or(default.accent),
            accent_hover: Color::parse_hex(&dto.accent_hover).unwrap_or(default.accent_hover),
            ink: Color::parse_hex(&dto.ink).unwrap_or(default.ink),
            text: Color::parse_hex(&dto.text).unwrap_or(default.text),
            body: Color::parse_hex(&dto.body).unwrap_or(default.body),
            muted: Color::parse_hex(&dto.muted).unwrap_or(default.muted),
            dim: Color::parse_hex(&dto.dim).unwrap_or(default.dim),
            radius_control: i32::from(dto.radius_control.clamp(2, 16)),
            radius_panel: i32::from(dto.radius_panel.clamp(2, 20)),
            radius_card: i32::from(dto.radius_card.clamp(2, 22)),
            font_family,
        }
    }

    fn hover_shift(&self, color: Color, amount: i16) -> Color {
        if self.dark {
            color.brighten(amount)
        } else {
            color.brighten(-amount)
        }
    }

    fn thumb_outer_radius(&self) -> i32 {
        (self.radius_card - 2).max(2)
    }

    fn thumb_inner_radius(&self) -> i32 {
        (self.radius_card - 5).max(1)
    }
}

const EXCLUDED_WINDOW_CLASSES: &[&str] = &[
    "Windows.UI.Core.CoreWindow",
    "Progman",
    "WorkerW",
    "Shell_TrayWnd",
    "Shell_SecondaryTrayWnd",
    "DummyDWMListenerWindow",
    "EdgeUiInputTopWndClass",
    "Button",
];

const WINDOW_TITLE: &str = "Демонстрация экрана";
const TAB_APPS: usize = 0;
const TAB_SCREENS: usize = 1;
const GRID_COLS: usize = 2;

const PRESET_OPTIONS: [(ScreenSharePreset, &str, &str); 3] = [
    (
        ScreenSharePreset::Fps15,
        "Чёткий текст",
        "1080p · 15 fps · 2.0 Мбит/с · Приоритет чёткости",
    ),
    (
        ScreenSharePreset::Fps30,
        "Стандарт",
        "1080p · 30 fps · 3.5 Мбит/с · Сбалансированное качество",
    ),
    (
        ScreenSharePreset::Fps60,
        "Плавное видео",
        "1080p · 60 fps · 5.5 Мбит/с · Для игр и динамичных сцен",
    ),
];

fn preset_title(preset: ScreenSharePreset) -> &'static str {
    PRESET_OPTIONS
        .iter()
        .find_map(|&(p, title, _)| (p == preset).then_some(title))
        .unwrap_or("Стандарт")
}

fn preset_summary(preset: ScreenSharePreset, sound: bool) -> String {
    format!(
        "{} · {}",
        preset.label(),
        if sound {
            "Со звуком"
        } else {
            "Без звука"
        }
    )
}

fn preset_full_summary(preset: ScreenSharePreset, sound: bool) -> String {
    format!(
        "{} · {} · {}",
        preset_title(preset),
        preset.label(),
        if sound {
            "Со звуком"
        } else {
            "Без звука"
        }
    )
}

const fn scale_px(n: i32, dpi: i32) -> i32 {
    (n * dpi + 48) / 96
}

const fn scaled_rect(dpi: i32, left: i32, top: i32, right: i32, bottom: i32) -> RECT {
    RECT {
        left: scale_px(left, dpi),
        top: scale_px(top, dpi),
        right: scale_px(right, dpi),
        bottom: scale_px(bottom, dpi),
    }
}

const fn rect_contains(rect: RECT, x: i32, y: i32) -> bool {
    x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom
}

fn intersect_rect(a: RECT, b: RECT) -> Option<RECT> {
    let left = a.left.max(b.left);
    let top = a.top.max(b.top);
    let right = a.right.min(b.right);
    let bottom = a.bottom.min(b.bottom);
    (right > left && bottom > top).then_some(RECT {
        left,
        top,
        right,
        bottom,
    })
}

#[derive(Clone, Copy)]
struct PickerLayout {
    client: RECT,
    tab_bar: RECT,
    apps_tab: RECT,
    screens_tab: RECT,
    grid_viewport: RECT,
    grid_content_right: i32,
    scrollbar_track: RECT,
    footer: RECT,
    footer_info_title: RECT,
    footer_info_sub: RECT,
    footer_sound: RECT,
    footer_settings: RECT,
    settings_back: RECT,
    settings_heading: RECT,
    settings_quality_label: RECT,
    settings_presets: [RECT; 3],
    settings_sound_label: RECT,
    settings_sound: RECT,
    settings_done: RECT,
}

const fn picker_layout(dpi: i32) -> PickerLayout {
    PickerLayout {
        client: scaled_rect(dpi, 0, 0, 760, 564),
        tab_bar: scaled_rect(dpi, 20, 16, 740, 58),
        apps_tab: scaled_rect(dpi, 23, 19, 378, 55),
        screens_tab: scaled_rect(dpi, 382, 19, 737, 55),
        grid_viewport: scaled_rect(dpi, 20, 72, 740, 486),
        grid_content_right: scale_px(726, dpi),
        scrollbar_track: scaled_rect(dpi, 730, 76, 736, 482),
        footer: scaled_rect(dpi, 0, 486, 760, 564),
        footer_info_title: scaled_rect(dpi, 20, 502, 526, 525),
        footer_info_sub: scaled_rect(dpi, 20, 526, 526, 546),
        footer_sound: scaled_rect(dpi, 550, 506, 692, 544),
        footer_settings: scaled_rect(dpi, 702, 506, 740, 544),
        settings_back: scaled_rect(dpi, 20, 20, 118, 54),
        settings_heading: scaled_rect(dpi, 132, 18, 740, 56),
        settings_quality_label: scaled_rect(dpi, 20, 76, 740, 94),
        settings_presets: [
            scaled_rect(dpi, 20, 102, 740, 164),
            scaled_rect(dpi, 20, 174, 740, 236),
            scaled_rect(dpi, 20, 246, 740, 308),
        ],
        settings_sound_label: scaled_rect(dpi, 20, 328, 740, 346),
        settings_sound: scaled_rect(dpi, 20, 354, 740, 420),
        settings_done: scaled_rect(dpi, 616, 506, 740, 544),
    }
}

#[derive(Clone, Copy)]
struct CardRect {
    card: RECT,
    thumb: RECT,
    thumb_inner: RECT,
    icon: RECT,
    label: RECT,
}

fn grid_metrics(layout: &PickerLayout, dpi: i32) -> (i32, i32, i32, i32, i32, i32, i32, i32) {
    let col_gap = scale_px(16, dpi);
    let row_gap = scale_px(16, dpi);
    let top_pad = scale_px(4, dpi);
    let bottom_pad = scale_px(12, dpi);
    let available_w = layout.grid_content_right - layout.grid_viewport.left;
    let card_w = (available_w - col_gap) / 2;
    let thumb_h = (card_w * 9 + 8) / 16;
    let label_gap = scale_px(8, dpi);
    let label_h = scale_px(22, dpi);
    let card_h = thumb_h + label_gap + label_h;
    (
        col_gap, row_gap, top_pad, bottom_pad, card_w, thumb_h, label_gap, card_h,
    )
}

fn grid_card_rect(layout: &PickerLayout, dpi: i32, index: usize, scroll_y: i32) -> CardRect {
    let (col_gap, row_gap, top_pad, _, card_w, thumb_h, label_gap, card_h) =
        grid_metrics(layout, dpi);
    let col = (index % GRID_COLS) as i32;
    let row = (index / GRID_COLS) as i32;
    let left = layout.grid_viewport.left + col * (card_w + col_gap);
    let top = layout.grid_viewport.top + top_pad + row * (card_h + row_gap) - scroll_y;
    let card = RECT {
        left,
        top,
        right: left + card_w,
        bottom: top + card_h,
    };
    let thumb = RECT {
        left,
        top,
        right: left + card_w,
        bottom: top + thumb_h,
    };
    let inset = scale_px(3, dpi).max(2);
    let thumb_inner = RECT {
        left: thumb.left + inset,
        top: thumb.top + inset,
        right: thumb.right - inset,
        bottom: thumb.bottom - inset,
    };
    let label_top = thumb.bottom + label_gap;
    let label_h = card.bottom - label_top;
    let icon_size = scale_px(16, dpi);
    let icon_top = label_top + (label_h - icon_size) / 2;
    let icon = RECT {
        left: left + scale_px(2, dpi),
        top: icon_top,
        right: left + scale_px(2, dpi) + icon_size,
        bottom: icon_top + icon_size,
    };
    let label = RECT {
        left: icon.right + scale_px(8, dpi),
        top: label_top,
        right: left + card_w,
        bottom: card.bottom,
    };
    CardRect {
        card,
        thumb,
        thumb_inner,
        icon,
        label,
    }
}

fn grid_content_height(layout: &PickerLayout, dpi: i32, count: usize) -> i32 {
    if count == 0 {
        return 0;
    }
    let (_, row_gap, top_pad, bottom_pad, _, _, _, card_h) = grid_metrics(layout, dpi);
    let rows = count.div_ceil(GRID_COLS) as i32;
    top_pad + rows * card_h + (rows - 1).max(0) * row_gap + bottom_pad
}

fn max_scroll(layout: &PickerLayout, dpi: i32, count: usize) -> i32 {
    let viewport_h = layout.grid_viewport.bottom - layout.grid_viewport.top;
    (grid_content_height(layout, dpi, count) - viewport_h).max(0)
}

fn scrollbar_thumb_rect(
    layout: &PickerLayout,
    dpi: i32,
    count: usize,
    scroll_y: i32,
) -> Option<RECT> {
    let max_s = max_scroll(layout, dpi, count);
    if max_s <= 0 {
        return None;
    }
    let track = layout.scrollbar_track;
    let track_h = track.bottom - track.top;
    let viewport_h = layout.grid_viewport.bottom - layout.grid_viewport.top;
    let content_h = grid_content_height(layout, dpi, count).max(1);
    let thumb_h = ((track_h as i64 * viewport_h as i64) / content_h as i64)
        .max(scale_px(32, dpi) as i64)
        .min(track_h as i64) as i32;
    let travel = (track_h - thumb_h).max(0);
    let clamped = scroll_y.clamp(0, max_s);
    let offset = ((travel as i64 * clamped as i64) / max_s as i64) as i32;
    Some(RECT {
        left: track.left,
        top: track.top + offset,
        right: track.right,
        bottom: track.top + offset + thumb_h,
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum HitTarget {
    Tab(usize),
    Card(usize),
    ScrollbarThumb,
    ScrollbarTrack,
    FooterSound,
    FooterSettings,
    SettingsBack,
    SettingsPreset(usize),
    SettingsSound,
    SettingsDone,
}

fn hit_test(
    layout: &PickerLayout,
    dpi: i32,
    settings_open: bool,
    count: usize,
    scroll_y: i32,
    x: i32,
    y: i32,
) -> Option<HitTarget> {
    if settings_open {
        if rect_contains(layout.settings_back, x, y) {
            return Some(HitTarget::SettingsBack);
        }
        for (idx, &rect) in layout.settings_presets.iter().enumerate() {
            if rect_contains(rect, x, y) {
                return Some(HitTarget::SettingsPreset(idx));
            }
        }
        if rect_contains(layout.settings_sound, x, y) {
            return Some(HitTarget::SettingsSound);
        }
        if rect_contains(layout.settings_done, x, y) {
            return Some(HitTarget::SettingsDone);
        }
        return None;
    }

    if rect_contains(layout.apps_tab, x, y) {
        return Some(HitTarget::Tab(TAB_APPS));
    }
    if rect_contains(layout.screens_tab, x, y) {
        return Some(HitTarget::Tab(TAB_SCREENS));
    }
    if rect_contains(layout.footer_sound, x, y) {
        return Some(HitTarget::FooterSound);
    }
    if rect_contains(layout.footer_settings, x, y) {
        return Some(HitTarget::FooterSettings);
    }
    if rect_contains(layout.grid_viewport, x, y) {
        if let Some(thumb) = scrollbar_thumb_rect(layout, dpi, count, scroll_y) {
            if rect_contains(thumb, x, y) {
                return Some(HitTarget::ScrollbarThumb);
            }
            let hit_track = RECT {
                left: layout.scrollbar_track.left - scale_px(3, dpi),
                top: layout.scrollbar_track.top,
                right: layout.scrollbar_track.right + scale_px(3, dpi),
                bottom: layout.scrollbar_track.bottom,
            };
            if rect_contains(hit_track, x, y) {
                return Some(HitTarget::ScrollbarTrack);
            }
        }
        for idx in 0..count {
            let card = grid_card_rect(layout, dpi, idx, scroll_y);
            if rect_contains(card.card, x, y) {
                return Some(HitTarget::Card(idx));
            }
        }
    }
    None
}

fn fit(area: RECT, width: i32, height: i32) -> RECT {
    let (width, height) = (width.max(1), height.max(1));
    let area_w = (area.right - area.left).max(1);
    let area_h = (area.bottom - area.top).max(1);
    let scale = (f64::from(area_w) / f64::from(width)).min(f64::from(area_h) / f64::from(height));
    let w = (f64::from(width) * scale).round().max(1.0) as i32;
    let h = (f64::from(height) * scale).round().max(1.0) as i32;
    let x = (area.left + area.right - w) / 2;
    let y = (area.top + area.bottom - h) / 2;
    RECT {
        left: x,
        top: y,
        right: x + w,
        bottom: y + h,
    }
}

fn clip_thumbnail_rects(
    fitted: RECT,
    viewport: RECT,
    src_w: i32,
    src_h: i32,
) -> Option<(RECT, RECT)> {
    if src_w <= 0 || src_h <= 0 {
        return None;
    }
    let dst = intersect_rect(fitted, viewport)?;
    let dst_w = fitted.right - fitted.left;
    let dst_h = fitted.bottom - fitted.top;
    if dst_w <= 0 || dst_h <= 0 {
        return None;
    }
    let src_left = ((dst.left - fitted.left) as i64 * src_w as i64 / dst_w as i64) as i32;
    let src_top = ((dst.top - fitted.top) as i64 * src_h as i64 / dst_h as i64) as i32;
    let src_right = ((dst.right - fitted.left) as i64 * src_w as i64 / dst_w as i64) as i32;
    let src_bottom = ((dst.bottom - fitted.top) as i64 * src_h as i64 / dst_h as i64) as i32;
    let src = RECT {
        left: src_left.clamp(0, src_w),
        top: src_top.clamp(0, src_h),
        right: src_right.clamp(0, src_w),
        bottom: src_bottom.clamp(0, src_h),
    };
    (src.right > src.left && src.bottom > src.top).then_some((dst, src))
}

fn format_monitor_names(raw: &[(Option<String>, u32, u32)]) -> Vec<String> {
    let mut counts: HashMap<String, usize> = HashMap::new();
    let trimmed: Vec<Option<String>> = raw
        .iter()
        .map(|(name, _, _)| {
            name.as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
        })
        .collect();
    for name in trimmed.iter().flatten() {
        *counts.entry(name.clone()).or_insert(0) += 1;
    }
    let mut seen: HashMap<String, usize> = HashMap::new();
    trimmed
        .into_iter()
        .enumerate()
        .map(|(index, name)| match name {
            Some(friendly) if counts.get(&friendly).copied().unwrap_or(0) > 1 => {
                let n = seen.entry(friendly.clone()).or_insert(0);
                *n += 1;
                format!("{friendly} ({n})")
            }
            Some(friendly) => friendly,
            None => format!("Экран {} · {} × {}", index + 1, raw[index].1, raw[index].2),
        })
        .collect()
}

fn wide_str_slice(buf: &[u16]) -> &[u16] {
    let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    &buf[..end]
}

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain([0]).collect()
}

fn display_friendly_names() -> HashMap<String, String> {
    let mut map = HashMap::new();
    let mut paths = Vec::new();
    let mut modes = Vec::new();
    for _ in 0..3 {
        let mut path_count = 0u32;
        let mut mode_count = 0u32;
        let status = unsafe {
            GetDisplayConfigBufferSizes(
                QDC_ONLY_ACTIVE_PATHS,
                &raw mut path_count,
                &raw mut mode_count,
            )
        };
        if status != ERROR_SUCCESS || path_count == 0 {
            return map;
        }
        paths.resize(path_count as usize, unsafe {
            std::mem::zeroed::<DISPLAYCONFIG_PATH_INFO>()
        });
        modes.resize(mode_count as usize, unsafe {
            std::mem::zeroed::<DISPLAYCONFIG_MODE_INFO>()
        });
        let status = unsafe {
            QueryDisplayConfig(
                QDC_ONLY_ACTIVE_PATHS,
                &raw mut path_count,
                paths.as_mut_ptr(),
                &raw mut mode_count,
                modes.as_mut_ptr(),
                null_mut(),
            )
        };
        if status == ERROR_SUCCESS {
            paths.truncate(path_count as usize);
            break;
        }
        if status != ERROR_INSUFFICIENT_BUFFER {
            return map;
        }
    }

    for path in &paths {
        let mut source_name = DISPLAYCONFIG_SOURCE_DEVICE_NAME {
            header: DISPLAYCONFIG_DEVICE_INFO_HEADER {
                r#type: DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME,
                size: size_of::<DISPLAYCONFIG_SOURCE_DEVICE_NAME>() as u32,
                adapterId: path.sourceInfo.adapterId,
                id: path.sourceInfo.id,
            },
            ..Default::default()
        };
        if unsafe { DisplayConfigGetDeviceInfo(&raw mut source_name.header) }
            != ERROR_SUCCESS as i32
        {
            continue;
        }
        let mut target_name = DISPLAYCONFIG_TARGET_DEVICE_NAME {
            header: DISPLAYCONFIG_DEVICE_INFO_HEADER {
                r#type: DISPLAYCONFIG_DEVICE_INFO_GET_TARGET_NAME,
                size: size_of::<DISPLAYCONFIG_TARGET_DEVICE_NAME>() as u32,
                adapterId: path.targetInfo.adapterId,
                id: path.targetInfo.id,
            },
            ..Default::default()
        };
        if unsafe { DisplayConfigGetDeviceInfo(&raw mut target_name.header) }
            != ERROR_SUCCESS as i32
        {
            continue;
        }
        let gdi_name = String::from_utf16_lossy(wide_str_slice(&source_name.viewGdiDeviceName));
        let friendly =
            String::from_utf16_lossy(wide_str_slice(&target_name.monitorFriendlyDeviceName));
        let friendly = friendly.trim();
        if !gdi_name.is_empty() && !friendly.is_empty() {
            map.insert(gdi_name, friendly.to_owned());
        }
    }
    map
}

fn monitor_gdi_name(monitor: Monitor) -> Option<String> {
    let mut info = MONITORINFOEXW::default();
    info.monitorInfo.cbSize = size_of::<MONITORINFOEXW>() as u32;
    if unsafe { GetMonitorInfoW(monitor.as_raw_hmonitor(), &raw mut info.monitorInfo) } == 0 {
        return None;
    }
    let name = String::from_utf16_lossy(wide_str_slice(&info.szDevice));
    (!name.is_empty()).then_some(name)
}

unsafe fn query_window_icon(hwnd: HWND) -> HICON {
    let mut raw: HICON = null_mut();
    for icon_kind in [ICON_SMALL2, ICON_SMALL, ICON_BIG] {
        let mut result: usize = 0;
        let ok = unsafe {
            SendMessageTimeoutW(
                hwnd,
                WM_GETICON,
                icon_kind as usize,
                0,
                SMTO_ABORTIFHUNG | SMTO_BLOCK,
                30,
                &raw mut result,
            )
        };
        if ok != 0 && result != 0 {
            raw = result as HICON;
            break;
        }
    }
    if raw.is_null() {
        for index in [GCLP_HICONSM, GCLP_HICON] {
            let value = unsafe { GetClassLongPtrW(hwnd, index) };
            if value != 0 {
                raw = value as HICON;
                break;
            }
        }
    }
    if raw.is_null() {
        return null_mut();
    }
    unsafe { CopyIcon(raw) }
}

unsafe fn monitor_preview(monitor: Monitor) -> (HBITMAP, i32, i32) {
    let mut info = MONITORINFO {
        cbSize: size_of::<MONITORINFO>() as _,
        ..Default::default()
    };
    if unsafe { GetMonitorInfoW(monitor.as_raw_hmonitor(), &mut info) } == 0 {
        return (null_mut(), 0, 0);
    }
    let rect = info.rcMonitor;
    let src_w = (rect.right - rect.left).max(1);
    let src_h = (rect.bottom - rect.top).max(1);
    let scale = (640.0 / f64::from(src_w)).min(360.0 / f64::from(src_h));
    let dst_w = (f64::from(src_w) * scale).round().max(1.0) as i32;
    let dst_h = (f64::from(src_h) * scale).round().max(1.0) as i32;

    let dc = unsafe { GetDC(null_mut()) };
    if dc.is_null() {
        return (null_mut(), 0, 0);
    }
    let memory = unsafe { CreateCompatibleDC(dc) };
    let bitmap = unsafe { CreateCompatibleBitmap(dc, dst_w, dst_h) };
    if memory.is_null() || bitmap.is_null() {
        if !bitmap.is_null() {
            unsafe { DeleteObject(bitmap) };
        }
        if !memory.is_null() {
            unsafe { DeleteDC(memory) };
        }
        unsafe { ReleaseDC(null_mut(), dc) };
        return (null_mut(), 0, 0);
    }
    let old = unsafe { SelectObject(memory, bitmap) };
    unsafe { SetStretchBltMode(memory, HALFTONE) };
    let ok = unsafe {
        StretchBlt(
            memory, 0, 0, dst_w, dst_h, dc, rect.left, rect.top, src_w, src_h, SRCCOPY,
        )
    };
    unsafe {
        SelectObject(memory, old);
        DeleteDC(memory);
        ReleaseDC(null_mut(), dc);
    }
    if ok == 0 {
        unsafe { DeleteObject(bitmap) };
        return (null_mut(), 0, 0);
    }
    (bitmap, dst_w, dst_h)
}

#[derive(Clone, Copy)]
struct RoundRectStyle {
    radius: f32,
    fill: Option<Color>,
    border: Option<Color>,
    border_width: f32,
}

struct Canvas<'a> {
    pixels: &'a mut [u32],
    width: i32,
    clip: RECT,
}

fn round_rect_sdf(px: f32, py: f32, cx: f32, cy: f32, half_w: f32, half_h: f32, r: f32) -> f32 {
    let qx = (px - cx).abs() - (half_w - r).max(0.0);
    let qy = (py - cy).abs() - (half_h - r).max(0.0);
    qx.max(0.0).hypot(qy.max(0.0)) + qx.max(qy).min(0.0) - r
}

fn segment_distance(px: f32, py: f32, x0: f32, y0: f32, x1: f32, y1: f32) -> f32 {
    let dx = x1 - x0;
    let dy = y1 - y0;
    let len_sq = dx * dx + dy * dy;
    let t = if len_sq <= 1e-6 {
        0.0
    } else {
        (((px - x0) * dx + (py - y0) * dy) / len_sq).clamp(0.0, 1.0)
    };
    (px - (x0 + dx * t)).hypot(py - (y0 + dy * t))
}

impl<'a> Canvas<'a> {
    fn new(pixels: &'a mut [u32], width: i32, height: i32) -> Self {
        Self {
            pixels,
            width,
            clip: RECT {
                left: 0,
                top: 0,
                right: width,
                bottom: height,
            },
        }
    }

    fn with_clip(&mut self, clip: RECT, f: impl FnOnce(&mut Self)) {
        let prev = self.clip;
        self.clip = intersect_rect(prev, clip).unwrap_or(RECT {
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
        });
        f(self);
        self.clip = prev;
    }

    fn fill_rect(&mut self, rect: RECT, color: Color) {
        let Some(bounds) = intersect_rect(rect, self.clip) else {
            return;
        };
        let value = color.bgra();
        let stride = self.width as usize;
        for y in bounds.top..bounds.bottom {
            let row = y as usize * stride;
            self.pixels[row + bounds.left as usize..row + bounds.right as usize].fill(value);
        }
    }

    fn blend_pixel(&mut self, x: i32, y: i32, color: Color, alpha: f32) {
        if x < self.clip.left || x >= self.clip.right || y < self.clip.top || y >= self.clip.bottom
        {
            return;
        }
        let idx = y as usize * self.width as usize + x as usize;
        self.pixels[idx] = Color::blend(self.pixels[idx], color, alpha);
    }

    fn draw_round_rect(&mut self, rect: RECT, style: RoundRectStyle) {
        if rect.right <= rect.left || rect.bottom <= rect.top {
            return;
        }
        let expanded = RECT {
            left: rect.left - 1,
            top: rect.top - 1,
            right: rect.right + 1,
            bottom: rect.bottom + 1,
        };
        let Some(bounds) = intersect_rect(expanded, self.clip) else {
            return;
        };
        let half_w = (rect.right - rect.left) as f32 * 0.5;
        let half_h = (rect.bottom - rect.top) as f32 * 0.5;
        let cx = rect.left as f32 + half_w;
        let cy = rect.top as f32 + half_h;
        let r = style.radius.min(half_w).min(half_h).max(0.0);
        let has_border = style.border.is_some() && style.border_width > 0.0;

        for y in bounds.top..bounds.bottom {
            let py = y as f32 + 0.5;
            let row = y as usize * self.width as usize;
            for x in bounds.left..bounds.right {
                let px = x as f32 + 0.5;
                let d = round_rect_sdf(px, py, cx, cy, half_w, half_h, r);
                let outer_a = (0.5 - d).clamp(0.0, 1.0);
                if outer_a <= 0.0 {
                    continue;
                }
                let idx = row + x as usize;
                let mut dst = self.pixels[idx];
                if has_border {
                    if let Some(border) = style.border {
                        dst = Color::blend(dst, border, outer_a);
                    }
                    if let Some(fill) = style.fill {
                        let inner_a = (0.5 - (d + style.border_width)).clamp(0.0, 1.0);
                        dst = Color::blend(dst, fill, inner_a);
                    }
                } else if let Some(fill) = style.fill {
                    dst = Color::blend(dst, fill, outer_a);
                }
                self.pixels[idx] = dst;
            }
        }
    }

    fn fill_circle(&mut self, cx: f32, cy: f32, radius: f32, color: Color) {
        let expanded = RECT {
            left: (cx - radius - 1.5).floor() as i32,
            top: (cy - radius - 1.5).floor() as i32,
            right: (cx + radius + 1.5).ceil() as i32,
            bottom: (cy + radius + 1.5).ceil() as i32,
        };
        let Some(bounds) = intersect_rect(expanded, self.clip) else {
            return;
        };
        for y in bounds.top..bounds.bottom {
            let py = y as f32 + 0.5;
            for x in bounds.left..bounds.right {
                let px = x as f32 + 0.5;
                let d = (px - cx).hypot(py - cy) - radius;
                let a = (0.5 - d).clamp(0.0, 1.0);
                if a > 0.0 {
                    self.blend_pixel(x, y, color, a);
                }
            }
        }
    }

    fn draw_ring(&mut self, cx: f32, cy: f32, outer_r: f32, inner_r: f32, color: Color) {
        let expanded = RECT {
            left: (cx - outer_r - 1.5).floor() as i32,
            top: (cy - outer_r - 1.5).floor() as i32,
            right: (cx + outer_r + 1.5).ceil() as i32,
            bottom: (cy + outer_r + 1.5).ceil() as i32,
        };
        let Some(bounds) = intersect_rect(expanded, self.clip) else {
            return;
        };
        for y in bounds.top..bounds.bottom {
            let py = y as f32 + 0.5;
            for x in bounds.left..bounds.right {
                let px = x as f32 + 0.5;
                let dist = (px - cx).hypot(py - cy);
                let outer_a = (0.5 - (dist - outer_r)).clamp(0.0, 1.0);
                let inner_a = (0.5 - (inner_r - dist)).clamp(0.0, 1.0);
                let a = (outer_a - inner_a).clamp(0.0, 1.0);
                if a > 0.0 {
                    self.blend_pixel(x, y, color, a);
                }
            }
        }
    }

    fn draw_line_aa(&mut self, x0: f32, y0: f32, x1: f32, y1: f32, thickness: f32, color: Color) {
        let pad = thickness * 0.5 + 1.5;
        let expanded = RECT {
            left: (x0.min(x1) - pad).floor() as i32,
            top: (y0.min(y1) - pad).floor() as i32,
            right: (x0.max(x1) + pad).ceil() as i32,
            bottom: (y0.max(y1) + pad).ceil() as i32,
        };
        let Some(bounds) = intersect_rect(expanded, self.clip) else {
            return;
        };
        let half_t = thickness * 0.5;
        for y in bounds.top..bounds.bottom {
            let py = y as f32 + 0.5;
            for x in bounds.left..bounds.right {
                let px = x as f32 + 0.5;
                let d = segment_distance(px, py, x0, y0, x1, y1) - half_t;
                let a = (0.5 - d).clamp(0.0, 1.0);
                if a > 0.0 {
                    self.blend_pixel(x, y, color, a);
                }
            }
        }
    }

    fn draw_arc_aa(
        &mut self,
        cx: f32,
        cy: f32,
        radius: f32,
        thickness: f32,
        max_abs_angle: f32,
        color: Color,
    ) {
        let pad = radius + thickness * 0.5 + 1.5;
        let expanded = RECT {
            left: (cx - pad).floor() as i32,
            top: (cy - pad).floor() as i32,
            right: (cx + pad).ceil() as i32,
            bottom: (cy + pad).ceil() as i32,
        };
        let Some(bounds) = intersect_rect(expanded, self.clip) else {
            return;
        };
        let half_t = thickness * 0.5;
        let end_x = cx + radius * max_abs_angle.cos();
        let end_y_top = cy - radius * max_abs_angle.sin();
        let end_y_bot = cy + radius * max_abs_angle.sin();
        for y in bounds.top..bounds.bottom {
            let py = y as f32 + 0.5;
            for x in bounds.left..bounds.right {
                let px = x as f32 + 0.5;
                let dx = px - cx;
                let dy = py - cy;
                let angle = dy.atan2(dx).abs();
                let dist = if angle <= max_abs_angle {
                    (dx.hypot(dy) - radius).abs()
                } else {
                    (px - end_x)
                        .hypot(py - end_y_top)
                        .min((px - end_x).hypot(py - end_y_bot))
                };
                let a = (0.5 - (dist - half_t)).clamp(0.0, 1.0);
                if a > 0.0 {
                    self.blend_pixel(x, y, color, a);
                }
            }
        }
    }

    fn draw_window_icon(&mut self, rect: RECT, color: Color) {
        let w = (rect.right - rect.left) as f32;
        let h = (rect.bottom - rect.top) as f32;
        let s = w.min(h);
        let cx = (rect.left + rect.right) as f32 * 0.5;
        let cy = (rect.top + rect.bottom) as f32 * 0.5;
        let bw = s * 0.88;
        let bh = s * 0.72;
        let left = cx - bw * 0.5;
        let top = cy - bh * 0.5;
        let frame = RECT {
            left: left.round() as i32,
            top: top.round() as i32,
            right: (left + bw).round() as i32,
            bottom: (top + bh).round() as i32,
        };
        let stroke = (s * 0.095).max(1.2);
        self.draw_round_rect(
            frame,
            RoundRectStyle {
                radius: s * 0.14,
                fill: None,
                border: Some(color),
                border_width: stroke,
            },
        );
        let bar_y = top + bh * 0.34;
        self.draw_line_aa(
            left + stroke * 0.6,
            bar_y,
            left + bw - stroke * 0.6,
            bar_y,
            stroke * 0.9,
            color,
        );
        let dot_y = top + bh * 0.19;
        let dot_r = (s * 0.048).max(0.9);
        self.fill_circle(left + bw * 0.24, dot_y, dot_r, color);
        self.fill_circle(left + bw * 0.40, dot_y, dot_r, color);
    }

    fn draw_monitor_icon(&mut self, rect: RECT, color: Color) {
        let w = (rect.right - rect.left) as f32;
        let h = (rect.bottom - rect.top) as f32;
        let s = w.min(h);
        let cx = (rect.left + rect.right) as f32 * 0.5;
        let cy = (rect.top + rect.bottom) as f32 * 0.5;
        let sw = s * 0.88;
        let sh = s * 0.58;
        let left = cx - sw * 0.5;
        let top = cy - s * 0.40;
        let screen = RECT {
            left: left.round() as i32,
            top: top.round() as i32,
            right: (left + sw).round() as i32,
            bottom: (top + sh).round() as i32,
        };
        let stroke = (s * 0.095).max(1.2);
        self.draw_round_rect(
            screen,
            RoundRectStyle {
                radius: s * 0.11,
                fill: None,
                border: Some(color),
                border_width: stroke,
            },
        );
        let neck_top = top + sh;
        let base_y = cy + s * 0.36;
        self.draw_line_aa(cx, neck_top, cx, base_y, stroke, color);
        self.draw_line_aa(cx - s * 0.22, base_y, cx + s * 0.22, base_y, stroke, color);
    }

    fn draw_gear_icon(&mut self, rect: RECT, color: Color, hole_color: Color) {
        let s = ((rect.right - rect.left).min(rect.bottom - rect.top)) as f32;
        let cx = (rect.left + rect.right) as f32 * 0.5;
        let cy = (rect.top + rect.bottom) as f32 * 0.5;
        let tooth_r = s * 0.37;
        let tooth_w = (s * 0.13).max(1.6);
        for i in 0..8 {
            let angle = i as f32 * std::f32::consts::FRAC_PI_4;
            let x0 = cx + angle.cos() * (s * 0.24);
            let y0 = cy + angle.sin() * (s * 0.24);
            let x1 = cx + angle.cos() * tooth_r;
            let y1 = cy + angle.sin() * tooth_r;
            self.draw_line_aa(x0, y0, x1, y1, tooth_w, color);
        }
        self.fill_circle(cx, cy, s * 0.30, color);
        self.fill_circle(cx, cy, s * 0.13, hole_color);
    }

    fn draw_speaker_icon(&mut self, rect: RECT, color: Color, muted: bool) {
        let s = ((rect.right - rect.left).min(rect.bottom - rect.top)) as f32;
        let cx = (rect.left + rect.right) as f32 * 0.5;
        let cy = (rect.top + rect.bottom) as f32 * 0.5;
        let body_left = cx - s * 0.38;
        let body_right = cx - s * 0.14;
        let body_top = cy - s * 0.16;
        let body_bot = cy + s * 0.16;
        let cone_right = cx + s * 0.04;
        let cone_top = cy - s * 0.34;
        let cone_bot = cy + s * 0.34;

        let expanded = RECT {
            left: body_left.floor() as i32 - 1,
            top: cone_top.floor() as i32 - 1,
            right: cone_right.ceil() as i32 + 1,
            bottom: cone_bot.ceil() as i32 + 1,
        };
        if let Some(bounds) = intersect_rect(expanded, self.clip) {
            let cone_span = (cone_right - body_right).max(0.5);
            for y in bounds.top..bounds.bottom {
                let py = y as f32 + 0.5;
                for x in bounds.left..bounds.right {
                    let px = x as f32 + 0.5;
                    let inside_box =
                        px >= body_left && px <= body_right && py >= body_top && py <= body_bot;
                    let t = ((px - body_right) / cone_span).clamp(0.0, 1.0);
                    let half_h = s * 0.16 + (s * 0.18) * t;
                    let inside_cone =
                        px >= body_right && px <= cone_right && (py - cy).abs() <= half_h;
                    if inside_box || inside_cone {
                        self.blend_pixel(x, y, color, 1.0);
                    }
                }
            }
        }

        let stroke = (s * 0.095).max(1.2);
        if muted {
            self.draw_line_aa(
                cx + s * 0.14,
                cy - s * 0.16,
                cx + s * 0.40,
                cy + s * 0.16,
                stroke,
                color,
            );
            self.draw_line_aa(
                cx + s * 0.40,
                cy - s * 0.16,
                cx + s * 0.14,
                cy + s * 0.16,
                stroke,
                color,
            );
        } else {
            self.draw_arc_aa(cx + s * 0.04, cy, s * 0.19, stroke, 0.78, color);
            self.draw_arc_aa(cx + s * 0.04, cy, s * 0.34, stroke, 0.85, color);
        }
    }

    fn draw_back_arrow(&mut self, rect: RECT, color: Color) {
        let s = ((rect.right - rect.left).min(rect.bottom - rect.top)) as f32;
        let cx = (rect.left + rect.right) as f32 * 0.5;
        let cy = (rect.top + rect.bottom) as f32 * 0.5;
        let stroke = (s * 0.11).max(1.3);
        let tip_x = cx - s * 0.30;
        let tail_x = cx + s * 0.32;
        self.draw_line_aa(tip_x, cy, tail_x, cy, stroke, color);
        self.draw_line_aa(tip_x, cy, tip_x + s * 0.25, cy - s * 0.25, stroke, color);
        self.draw_line_aa(tip_x, cy, tip_x + s * 0.25, cy + s * 0.25, stroke, color);
    }
}

struct Entry {
    source: Source,
    name: String,
    bitmap: HBITMAP,
    bitmap_w: i32,
    bitmap_h: i32,
    icon: HICON,
    thumbnail: Cell<isize>,
    thumbnail_failed: Cell<bool>,
}

impl Drop for Entry {
    fn drop(&mut self) {
        let thumb = self.thumbnail.replace(0);
        if thumb != 0 {
            unsafe { DwmUnregisterThumbnail(thumb) };
        }
        if !self.bitmap.is_null() {
            unsafe { DeleteObject(self.bitmap) };
        }
        if !self.icon.is_null() {
            unsafe { DestroyIcon(self.icon) };
        }
    }
}

struct BackBuffer {
    dc: HDC,
    bitmap: HBITMAP,
    old_bitmap: HGDIOBJ,
    bits: *mut u32,
    width: i32,
    height: i32,
}

impl BackBuffer {
    unsafe fn new(width: i32, height: i32) -> Option<Self> {
        let screen = unsafe { GetDC(null_mut()) };
        if screen.is_null() {
            return None;
        }
        let dc = unsafe { CreateCompatibleDC(screen) };
        unsafe { ReleaseDC(null_mut(), screen) };
        if dc.is_null() {
            return None;
        }
        let mut bmi = BITMAPINFO::default();
        bmi.bmiHeader.biSize = size_of::<BITMAPINFOHEADER>() as u32;
        bmi.bmiHeader.biWidth = width;
        bmi.bmiHeader.biHeight = -height;
        bmi.bmiHeader.biPlanes = 1;
        bmi.bmiHeader.biBitCount = 32;
        bmi.bmiHeader.biCompression = BI_RGB;

        let mut bits: *mut std::ffi::c_void = null_mut();
        let bitmap =
            unsafe { CreateDIBSection(dc, &bmi, DIB_RGB_COLORS, &raw mut bits, null_mut(), 0) };
        if bitmap.is_null() || bits.is_null() {
            if !bitmap.is_null() {
                unsafe { DeleteObject(bitmap) };
            }
            unsafe { DeleteDC(dc) };
            return None;
        }
        let old_bitmap = unsafe { SelectObject(dc, bitmap) };
        Some(Self {
            dc,
            bitmap,
            old_bitmap,
            bits: bits.cast(),
            width,
            height,
        })
    }

    fn pixels(&mut self) -> &mut [u32] {
        let len = (self.width as usize) * (self.height as usize);
        unsafe { std::slice::from_raw_parts_mut(self.bits, len) }
    }
}

impl Drop for BackBuffer {
    fn drop(&mut self) {
        unsafe {
            SelectObject(self.dc, self.old_bitmap);
            DeleteObject(self.bitmap);
            DeleteDC(self.dc);
        }
    }
}

struct Fonts {
    regular: HFONT,
    medium: HFONT,
    semibold: HFONT,
    small: HFONT,
    section: HFONT,
}

impl Drop for Fonts {
    fn drop(&mut self) {
        unsafe {
            DeleteObject(self.regular);
            DeleteObject(self.medium);
            DeleteObject(self.semibold);
            DeleteObject(self.small);
            DeleteObject(self.section);
        }
    }
}

struct Dialog {
    tabs: [Vec<Entry>; 2],
    current: Cell<usize>,
    scroll_y: Cell<i32>,
    hovered: Cell<Option<HitTarget>>,
    pressed: Cell<Option<HitTarget>>,
    focused_card: Cell<Option<usize>>,
    settings_open: Cell<bool>,
    dragging_scroll: Cell<Option<(i32, i32)>>,
    tracking_mouse: Cell<bool>,
    fonts: Fonts,
    font_resource: HANDLE,
    buffer: RefCell<Option<BackBuffer>>,
    result: RefCell<Option<Selection>>,
    closing: Cell<bool>,
    sound: Cell<bool>,
    fps: Cell<ScreenSharePreset>,
    dpi: i32,
    theme: PickerTheme,
}

impl Dialog {
    fn px(&self, n: i32) -> i32 {
        scale_px(n, self.dpi)
    }

    fn layout(&self) -> PickerLayout {
        picker_layout(self.dpi)
    }

    fn current_entries(&self) -> &[Entry] {
        &self.tabs[self.current.get()]
    }

    fn clamp_scroll(&self, next: i32) -> i32 {
        let max_s = max_scroll(&self.layout(), self.dpi, self.current_entries().len());
        let clamped = next.clamp(0, max_s);
        self.scroll_y.set(clamped);
        clamped
    }

    fn ensure_card_visible(&self, index: usize) {
        let layout = self.layout();
        let scroll_y = self.scroll_y.get();
        let card = grid_card_rect(&layout, self.dpi, index, scroll_y);
        let pad = self.px(6);
        let next = if card.card.top - pad < layout.grid_viewport.top {
            scroll_y - (layout.grid_viewport.top - (card.card.top - pad))
        } else if card.card.bottom + pad > layout.grid_viewport.bottom {
            scroll_y + ((card.card.bottom + pad) - layout.grid_viewport.bottom)
        } else {
            scroll_y
        };
        self.clamp_scroll(next);
    }

    fn select_and_close(&self, index: usize) {
        let Some(entry) = self.current_entries().get(index) else {
            return;
        };
        *self.result.borrow_mut() = Some(Selection {
            source: entry.source,
            preferences: PickerPreferences {
                preset: self.fps.get(),
                sound: self.sound.get(),
            },
            title: entry.name.clone(),
        });
        self.closing.set(true);
    }

    fn switch_tab(&self, hwnd: HWND, tab: usize) {
        if tab > TAB_SCREENS || self.current.get() == tab {
            return;
        }
        self.current.set(tab);
        self.scroll_y.set(0);
        self.hovered.set(None);
        self.pressed.set(None);
        self.dragging_scroll.set(None);
        self.focused_card
            .set((!self.tabs[tab].is_empty()).then_some(0));
        unsafe {
            self.sync_thumbnails(hwnd);
            InvalidateRect(hwnd, null_mut(), 0);
        }
    }

    fn set_settings_open(&self, hwnd: HWND, open: bool) {
        if self.settings_open.get() == open {
            return;
        }
        self.settings_open.set(open);
        self.hovered.set(None);
        self.pressed.set(None);
        self.dragging_scroll.set(None);
        unsafe {
            self.sync_thumbnails(hwnd);
            InvalidateRect(hwnd, null_mut(), 0);
        }
    }

    unsafe fn hide_all_thumbnails(&self) {
        for entry in &self.tabs[TAB_APPS] {
            let thumb = entry.thumbnail.get();
            if thumb != 0 {
                let props = DWM_THUMBNAIL_PROPERTIES {
                    dwFlags: DWM_TNP_VISIBLE,
                    fVisible: 0,
                    ..Default::default()
                };
                unsafe { DwmUpdateThumbnailProperties(thumb, &props) };
            }
        }
    }

    unsafe fn unregister_all_thumbnails(&self) {
        for tab in &self.tabs {
            for entry in tab {
                let thumb = entry.thumbnail.replace(0);
                if thumb != 0 {
                    unsafe { DwmUnregisterThumbnail(thumb) };
                }
            }
        }
    }

    unsafe fn sync_thumbnails(&self, hwnd: HWND) {
        if self.settings_open.get() || self.current.get() != TAB_APPS {
            unsafe { self.hide_all_thumbnails() };
            return;
        }
        let layout = self.layout();
        let scroll_y = self.scroll_y.get();
        let viewport = layout.grid_viewport;
        for (idx, entry) in self.tabs[TAB_APPS].iter().enumerate() {
            let Source::Window { window, .. } = entry.source else {
                continue;
            };
            let card = grid_card_rect(&layout, self.dpi, idx, scroll_y);
            let visible_area = intersect_rect(card.thumb_inner, viewport);
            if visible_area.is_none() {
                let thumb = entry.thumbnail.get();
                if thumb != 0 {
                    let props = DWM_THUMBNAIL_PROPERTIES {
                        dwFlags: DWM_TNP_VISIBLE,
                        fVisible: 0,
                        ..Default::default()
                    };
                    unsafe { DwmUpdateThumbnailProperties(thumb, &props) };
                }
                continue;
            }
            if entry.thumbnail_failed.get() {
                continue;
            }
            let mut thumb = entry.thumbnail.get();
            if thumb == 0 {
                let mut created = 0;
                if unsafe { DwmRegisterThumbnail(hwnd, window.as_raw_hwnd(), &mut created) } >= 0 {
                    entry.thumbnail.set(created);
                    thumb = created;
                } else {
                    entry.thumbnail_failed.set(true);
                    continue;
                }
            }
            let mut size = Default::default();
            if unsafe { DwmQueryThumbnailSourceSize(thumb, &mut size) } < 0
                || size.cx <= 0
                || size.cy <= 0
            {
                let props = DWM_THUMBNAIL_PROPERTIES {
                    dwFlags: DWM_TNP_VISIBLE,
                    fVisible: 0,
                    ..Default::default()
                };
                unsafe { DwmUpdateThumbnailProperties(thumb, &props) };
                continue;
            }
            let fitted = fit(card.thumb_inner, size.cx, size.cy);
            let Some((dst, src)) = clip_thumbnail_rects(fitted, viewport, size.cx, size.cy) else {
                let props = DWM_THUMBNAIL_PROPERTIES {
                    dwFlags: DWM_TNP_VISIBLE,
                    fVisible: 0,
                    ..Default::default()
                };
                unsafe { DwmUpdateThumbnailProperties(thumb, &props) };
                continue;
            };
            let props = DWM_THUMBNAIL_PROPERTIES {
                dwFlags: DWM_TNP_RECTDESTINATION | DWM_TNP_RECTSOURCE | DWM_TNP_VISIBLE,
                rcDestination: dst,
                rcSource: src,
                fVisible: 1,
                ..Default::default()
            };
            if unsafe { DwmUpdateThumbnailProperties(thumb, &props) } < 0 {
                let old = entry.thumbnail.replace(0);
                if old != 0 {
                    unsafe { DwmUnregisterThumbnail(old) };
                }
                entry.thumbnail_failed.set(true);
            }
        }
    }

    unsafe fn paint(&self, hwnd: HWND) {
        let mut paint = PAINTSTRUCT::default();
        let target_dc = unsafe { BeginPaint(hwnd, &mut paint) };
        let layout = self.layout();
        let w = layout.client.right;
        let h = layout.client.bottom;

        {
            let mut buf_guard = self.buffer.borrow_mut();
            let needs_create = buf_guard
                .as_ref()
                .is_none_or(|buf| buf.width != w || buf.height != h);
            if needs_create {
                *buf_guard = unsafe { BackBuffer::new(w, h) };
            }
            if let Some(buffer) = buf_guard.as_mut() {
                unsafe { GdiFlush() };
                let dc = buffer.dc;
                let pixels = buffer.pixels();
                let mut canvas = Canvas::new(pixels, w, h);
                canvas.fill_rect(layout.client, self.theme.bg);

                if self.settings_open.get() {
                    self.paint_settings_canvas(&mut canvas, &layout);
                    unsafe { self.paint_settings_text(dc, &layout) };
                } else {
                    self.paint_grid_canvas(&mut canvas, &layout);
                    unsafe { self.paint_grid_overlay(dc, &layout) };
                }

                unsafe {
                    BitBlt(target_dc, 0, 0, w, h, dc, 0, 0, SRCCOPY);
                }
            }
        }

        unsafe { EndPaint(hwnd, &paint) };
    }

    fn paint_grid_canvas(&self, canvas: &mut Canvas<'_>, layout: &PickerLayout) {
        let hovered = self.hovered.get();
        let active_tab = self.current.get();
        let t = &self.theme;

        // Top segmented tab bar.
        canvas.draw_round_rect(
            layout.tab_bar,
            RoundRectStyle {
                radius: self.px(t.radius_panel) as f32,
                fill: Some(t.sidebar),
                border: Some(t.border),
                border_width: 1.0,
            },
        );
        for (tab, rect) in [
            (TAB_APPS, layout.apps_tab),
            (TAB_SCREENS, layout.screens_tab),
        ] {
            let active = active_tab == tab;
            let is_hover = hovered == Some(HitTarget::Tab(tab));
            let (fill, border) = if active {
                (Some(t.selected), Some(t.selected_border))
            } else if is_hover {
                (Some(t.surface), None)
            } else {
                (None, None)
            };
            if fill.is_some() || border.is_some() {
                canvas.draw_round_rect(
                    rect,
                    RoundRectStyle {
                        radius: self.px(t.radius_control) as f32,
                        fill,
                        border,
                        border_width: 1.0,
                    },
                );
            }
            let icon_color = if active {
                t.accent
            } else if is_hover {
                t.body
            } else {
                t.muted
            };
            let icon_size = self.px(16);
            let text_approx = if tab == TAB_APPS {
                self.px(86)
            } else {
                self.px(78)
            };
            let gap = self.px(8);
            let start_x =
                rect.left + (rect.right - rect.left - (icon_size + gap + text_approx)) / 2;
            let icon_y = rect.top + (rect.bottom - rect.top - icon_size) / 2;
            let icon_rect = RECT {
                left: start_x,
                top: icon_y,
                right: start_x + icon_size,
                bottom: icon_y + icon_size,
            };
            if tab == TAB_APPS {
                canvas.draw_window_icon(icon_rect, icon_color);
            } else {
                canvas.draw_monitor_icon(icon_rect, icon_color);
            }
        }

        // Grid cards clipped to viewport.
        let entries = self.current_entries();
        let scroll_y = self.scroll_y.get();
        let focused = self.focused_card.get();
        let radius_outer = self.px(t.thumb_outer_radius()) as f32;
        let radius_inner = self.px(t.thumb_inner_radius()) as f32;

        canvas.with_clip(layout.grid_viewport, |clipped| {
            for (idx, entry) in entries.iter().enumerate() {
                let card = grid_card_rect(layout, self.dpi, idx, scroll_y);
                if card.card.bottom <= layout.grid_viewport.top
                    || card.card.top >= layout.grid_viewport.bottom
                {
                    continue;
                }
                let is_hover = hovered == Some(HitTarget::Card(idx));
                let is_focused = focused == Some(idx);
                let emphasized = is_hover || is_focused;
                let border_color = if emphasized { t.accent } else { t.border };
                let border_w = if emphasized {
                    self.px(2).max(2) as f32
                } else {
                    1.0
                };
                clipped.draw_round_rect(
                    card.thumb,
                    RoundRectStyle {
                        radius: radius_outer,
                        fill: Some(t.sidebar),
                        border: Some(border_color),
                        border_width: border_w,
                    },
                );

                let is_window_missing_preview = matches!(entry.source, Source::Window { .. })
                    && (entry.thumbnail_failed.get() || entry.thumbnail.get() == 0);
                let is_monitor_missing_preview =
                    matches!(entry.source, Source::Monitor(_)) && entry.bitmap.is_null();
                if is_window_missing_preview || is_monitor_missing_preview {
                    clipped.draw_round_rect(
                        card.thumb_inner,
                        RoundRectStyle {
                            radius: radius_inner,
                            fill: Some(t.surface),
                            border: None,
                            border_width: 0.0,
                        },
                    );
                    let ph_size = self.px(32);
                    let cx = (card.thumb_inner.left + card.thumb_inner.right) / 2;
                    let cy = (card.thumb_inner.top + card.thumb_inner.bottom) / 2;
                    let ph = RECT {
                        left: cx - ph_size / 2,
                        top: cy - ph_size / 2,
                        right: cx + ph_size / 2,
                        bottom: cy + ph_size / 2,
                    };
                    if matches!(entry.source, Source::Window { .. }) {
                        clipped.draw_window_icon(ph, t.dim);
                    } else {
                        clipped.draw_monitor_icon(ph, t.dim);
                    }
                }

                // Draw fallback vector icon next to label when HICON is absent or entry is monitor.
                if matches!(entry.source, Source::Monitor(_)) {
                    clipped
                        .draw_monitor_icon(card.icon, if emphasized { t.accent } else { t.muted });
                } else if entry.icon.is_null() {
                    clipped
                        .draw_window_icon(card.icon, if emphasized { t.accent } else { t.muted });
                }
            }
        });

        // Custom scrollbar thumb.
        if let Some(thumb) = scrollbar_thumb_rect(layout, self.dpi, entries.len(), scroll_y) {
            let active =
                self.dragging_scroll.get().is_some() || hovered == Some(HitTarget::ScrollbarThumb);
            let color = if active {
                t.muted
            } else {
                t.hover_shift(t.border, 16)
            };
            canvas.draw_round_rect(
                thumb,
                RoundRectStyle {
                    radius: ((thumb.right - thumb.left) as f32) * 0.5,
                    fill: Some(color),
                    border: None,
                    border_width: 0.0,
                },
            );
        }

        // Footer bar + divider.
        canvas.fill_rect(layout.footer, t.bar);
        canvas.fill_rect(
            RECT {
                left: layout.footer.left,
                top: layout.footer.top,
                right: layout.footer.right,
                bottom: layout.footer.top + 1,
            },
            t.border,
        );

        // Quick sound toggle button.
        let sound_on = self.sound.get();
        let sound_hover = hovered == Some(HitTarget::FooterSound);
        let (sound_fill, sound_border, sound_color) = if sound_on {
            (
                if sound_hover {
                    t.hover_shift(t.selected, 8)
                } else {
                    t.selected
                },
                t.selected_border,
                t.accent,
            )
        } else {
            (
                if sound_hover {
                    t.hover_shift(t.raised, 8)
                } else {
                    t.raised
                },
                if sound_hover {
                    t.selected_border
                } else {
                    t.border
                },
                if sound_hover { t.text } else { t.muted },
            )
        };
        canvas.draw_round_rect(
            layout.footer_sound,
            RoundRectStyle {
                radius: self.px(t.radius_control) as f32,
                fill: Some(sound_fill),
                border: Some(sound_border),
                border_width: 1.0,
            },
        );
        let sp_size = self.px(16);
        let sp_left = layout.footer_sound.left + self.px(14);
        let sp_top = layout.footer_sound.top
            + (layout.footer_sound.bottom - layout.footer_sound.top - sp_size) / 2;
        canvas.draw_speaker_icon(
            RECT {
                left: sp_left,
                top: sp_top,
                right: sp_left + sp_size,
                bottom: sp_top + sp_size,
            },
            sound_color,
            !sound_on,
        );

        // Settings gear button.
        let gear_hover = hovered == Some(HitTarget::FooterSettings);
        let gear_fill = if gear_hover { t.selected } else { t.raised };
        let gear_border = if gear_hover {
            t.selected_border
        } else {
            t.border
        };
        let gear_color = if gear_hover { t.accent } else { t.body };
        canvas.draw_round_rect(
            layout.footer_settings,
            RoundRectStyle {
                radius: self.px(t.radius_control) as f32,
                fill: Some(gear_fill),
                border: Some(gear_border),
                border_width: 1.0,
            },
        );
        let gpad = self.px(9);
        canvas.draw_gear_icon(
            RECT {
                left: layout.footer_settings.left + gpad,
                top: layout.footer_settings.top + gpad,
                right: layout.footer_settings.right - gpad,
                bottom: layout.footer_settings.bottom - gpad,
            },
            gear_color,
            gear_fill,
        );
    }

    unsafe fn paint_grid_overlay(&self, dc: HDC, layout: &PickerLayout) {
        let hovered = self.hovered.get();
        let active_tab = self.current.get();
        let t = &self.theme;

        // Tab labels.
        unsafe { SelectObject(dc, self.fonts.medium) };
        for (tab, rect, title, approx_w) in [
            (TAB_APPS, layout.apps_tab, "Приложения", self.px(86)),
            (TAB_SCREENS, layout.screens_tab, "Весь экран", self.px(78)),
        ] {
            let active = active_tab == tab;
            let is_hover = hovered == Some(HitTarget::Tab(tab));
            let color = if active {
                t.accent
            } else if is_hover {
                t.text
            } else {
                t.muted
            };
            let icon_size = self.px(16);
            let gap = self.px(8);
            let start_x = rect.left + (rect.right - rect.left - (icon_size + gap + approx_w)) / 2;
            let text_rect = RECT {
                left: start_x + icon_size + gap,
                top: rect.top,
                right: rect.right - self.px(8),
                bottom: rect.bottom,
            };
            unsafe { label(dc, title, text_rect, color, DT_LEFT) };
        }

        // Clipped grid pass for monitor bitmaps, window HICONs, and labels.
        let entries = self.current_entries();
        let scroll_y = self.scroll_y.get();
        let focused = self.focused_card.get();
        let viewport_rgn = unsafe {
            CreateRectRgn(
                layout.grid_viewport.left,
                layout.grid_viewport.top,
                layout.grid_viewport.right,
                layout.grid_viewport.bottom,
            )
        };
        unsafe { SelectClipRgn(dc, viewport_rgn) };

        if entries.is_empty() {
            let empty_text = if active_tab == TAB_APPS {
                "Нет доступных окон"
            } else {
                "Нет доступных экранов"
            };
            unsafe {
                SelectObject(dc, self.fonts.regular);
                label(dc, empty_text, layout.grid_viewport, t.muted, DT_CENTER);
            }
        } else {
            let corner = self.px(t.thumb_inner_radius() * 2);
            for (idx, entry) in entries.iter().enumerate() {
                let card = grid_card_rect(layout, self.dpi, idx, scroll_y);
                if card.card.bottom <= layout.grid_viewport.top
                    || card.card.top >= layout.grid_viewport.bottom
                {
                    continue;
                }
                if !entry.bitmap.is_null() && entry.bitmap_w > 0 && entry.bitmap_h > 0 {
                    let round_rgn = unsafe {
                        CreateRoundRectRgn(
                            card.thumb_inner.left,
                            card.thumb_inner.top,
                            card.thumb_inner.right + 1,
                            card.thumb_inner.bottom + 1,
                            corner,
                            corner,
                        )
                    };
                    let combined = unsafe { CreateRectRgn(0, 0, 0, 0) };
                    unsafe {
                        CombineRgn(combined, round_rgn, viewport_rgn, RGN_AND);
                        SelectClipRgn(dc, combined);
                    }
                    let dst = fit(card.thumb_inner, entry.bitmap_w, entry.bitmap_h);
                    let memory = unsafe { CreateCompatibleDC(dc) };
                    let old = unsafe { SelectObject(memory, entry.bitmap) };
                    unsafe {
                        SetStretchBltMode(dc, HALFTONE);
                        StretchBlt(
                            dc,
                            dst.left,
                            dst.top,
                            dst.right - dst.left,
                            dst.bottom - dst.top,
                            memory,
                            0,
                            0,
                            entry.bitmap_w,
                            entry.bitmap_h,
                            SRCCOPY,
                        );
                        SelectObject(memory, old);
                        DeleteDC(memory);
                        SelectClipRgn(dc, viewport_rgn);
                        DeleteObject(combined);
                        DeleteObject(round_rgn);
                    }
                }

                if matches!(entry.source, Source::Window { .. }) && !entry.icon.is_null() {
                    let icon_size = card.icon.right - card.icon.left;
                    unsafe {
                        DrawIconEx(
                            dc,
                            card.icon.left,
                            card.icon.top,
                            entry.icon,
                            icon_size,
                            icon_size,
                            0,
                            null_mut(),
                            DI_NORMAL,
                        );
                    }
                }

                let emphasized = hovered == Some(HitTarget::Card(idx)) || focused == Some(idx);
                unsafe {
                    SelectObject(dc, self.fonts.regular);
                    label(
                        dc,
                        &entry.name,
                        card.label,
                        if emphasized { t.accent } else { t.text },
                        DT_LEFT,
                    );
                }
            }
        }

        unsafe {
            SelectClipRgn(dc, null_mut());
            DeleteObject(viewport_rgn);
        }

        // Footer text.
        let preset = self.fps.get();
        let sound_on = self.sound.get();
        unsafe {
            SelectObject(dc, self.fonts.semibold);
            label(
                dc,
                preset_title(preset),
                layout.footer_info_title,
                t.text,
                DT_LEFT,
            );
            SelectObject(dc, self.fonts.small);
            label(
                dc,
                &preset_summary(preset, sound_on),
                layout.footer_info_sub,
                t.muted,
                DT_LEFT,
            );

            let sound_hover = hovered == Some(HitTarget::FooterSound);
            let sound_color = if sound_on {
                t.accent
            } else if sound_hover {
                t.text
            } else {
                t.muted
            };
            let sound_label_rect = RECT {
                left: layout.footer_sound.left + self.px(36),
                top: layout.footer_sound.top,
                right: layout.footer_sound.right - self.px(10),
                bottom: layout.footer_sound.bottom,
            };
            SelectObject(dc, self.fonts.medium);
            label(
                dc,
                if sound_on {
                    "Со звуком"
                } else {
                    "Без звука"
                },
                sound_label_rect,
                sound_color,
                DT_CENTER,
            );
        }
    }

    fn paint_settings_canvas(&self, canvas: &mut Canvas<'_>, layout: &PickerLayout) {
        let hovered = self.hovered.get();
        let current_preset = self.fps.get();
        let sound_on = self.sound.get();
        let t = &self.theme;

        // Back button.
        let back_hover = hovered == Some(HitTarget::SettingsBack);
        canvas.draw_round_rect(
            layout.settings_back,
            RoundRectStyle {
                radius: self.px(t.radius_control) as f32,
                fill: Some(if back_hover { t.selected } else { t.raised }),
                border: Some(if back_hover {
                    t.selected_border
                } else {
                    t.border
                }),
                border_width: 1.0,
            },
        );
        let arrow_size = self.px(16);
        let arrow_left = layout.settings_back.left + self.px(12);
        let arrow_top = layout.settings_back.top
            + (layout.settings_back.bottom - layout.settings_back.top - arrow_size) / 2;
        canvas.draw_back_arrow(
            RECT {
                left: arrow_left,
                top: arrow_top,
                right: arrow_left + arrow_size,
                bottom: arrow_top + arrow_size,
            },
            if back_hover { t.accent } else { t.body },
        );

        // Quality preset radio cards (.server-choice style).
        for (idx, &(preset, _, _)) in PRESET_OPTIONS.iter().enumerate() {
            let rect = layout.settings_presets[idx];
            let selected = preset == current_preset;
            let is_hover = hovered == Some(HitTarget::SettingsPreset(idx));
            let (fill, border) = if selected {
                (t.selected, t.selected_border)
            } else if is_hover {
                (t.surface, t.selected_border)
            } else {
                (t.sidebar, t.border)
            };
            canvas.draw_round_rect(
                rect,
                RoundRectStyle {
                    radius: self.px(t.radius_card) as f32,
                    fill: Some(fill),
                    border: Some(border),
                    border_width: 1.0,
                },
            );
            let radio_r = self.px(8) as f32;
            let rcx = (rect.right - self.px(24)) as f32;
            let rcy = (rect.top + rect.bottom) as f32 * 0.5;
            if selected {
                canvas.draw_ring(rcx, rcy, radio_r, radio_r - 1.5, t.accent);
                canvas.fill_circle(rcx, rcy, self.px(4) as f32, t.accent);
            } else {
                canvas.draw_ring(
                    rcx,
                    rcy,
                    radio_r,
                    radio_r - 1.5,
                    t.hover_shift(t.border, 24),
                );
            }
        }

        // Sound toggle card (.ui-switch style).
        let sound_hover = hovered == Some(HitTarget::SettingsSound);
        canvas.draw_round_rect(
            layout.settings_sound,
            RoundRectStyle {
                radius: self.px(t.radius_card) as f32,
                fill: Some(if sound_hover { t.surface } else { t.sidebar }),
                border: Some(if sound_hover {
                    t.selected_border
                } else {
                    t.border
                }),
                border_width: 1.0,
            },
        );
        let sw_w = self.px(42);
        let sw_h = self.px(24);
        let sw_right = layout.settings_sound.right - self.px(16);
        let sw_top = layout.settings_sound.top
            + (layout.settings_sound.bottom - layout.settings_sound.top - sw_h) / 2;
        let sw_rect = RECT {
            left: sw_right - sw_w,
            top: sw_top,
            right: sw_right,
            bottom: sw_top + sw_h,
        };
        canvas.draw_round_rect(
            sw_rect,
            RoundRectStyle {
                radius: sw_h as f32 * 0.5,
                fill: Some(if sound_on { t.accent } else { t.raised }),
                border: Some(if sound_on { t.accent } else { t.border }),
                border_width: 1.0,
            },
        );
        let thumb_r = self.px(8) as f32;
        let tcy = sw_rect.top as f32 + sw_h as f32 * 0.5;
        let tcx = if sound_on {
            sw_rect.right as f32 - self.px(12) as f32
        } else {
            sw_rect.left as f32 + self.px(12) as f32
        };
        canvas.fill_circle(tcx, tcy, thumb_r, if sound_on { t.ink } else { t.muted });

        // Footer bar + divider.
        canvas.fill_rect(layout.footer, t.bar);
        canvas.fill_rect(
            RECT {
                left: layout.footer.left,
                top: layout.footer.top,
                right: layout.footer.right,
                bottom: layout.footer.top + 1,
            },
            t.border,
        );

        // Primary "Готово" button.
        let done_hover = hovered == Some(HitTarget::SettingsDone);
        canvas.draw_round_rect(
            layout.settings_done,
            RoundRectStyle {
                radius: self.px(t.radius_control) as f32,
                fill: Some(if done_hover { t.accent_hover } else { t.accent }),
                border: None,
                border_width: 0.0,
            },
        );
    }

    unsafe fn paint_settings_text(&self, dc: HDC, layout: &PickerLayout) {
        let hovered = self.hovered.get();
        let current_preset = self.fps.get();
        let sound_on = self.sound.get();
        let t = &self.theme;

        unsafe {
            let back_hover = hovered == Some(HitTarget::SettingsBack);
            SelectObject(dc, self.fonts.medium);
            let back_text = RECT {
                left: layout.settings_back.left + self.px(30),
                top: layout.settings_back.top,
                right: layout.settings_back.right - self.px(10),
                bottom: layout.settings_back.bottom,
            };
            label(
                dc,
                "Назад",
                back_text,
                if back_hover { t.accent } else { t.body },
                DT_CENTER,
            );

            SelectObject(dc, self.fonts.semibold);
            label(
                dc,
                "Настройки трансляции",
                layout.settings_heading,
                t.text,
                DT_LEFT,
            );

            SelectObject(dc, self.fonts.section);
            label(
                dc,
                "КАЧЕСТВО И ЧАСТОТА КАДРОВ",
                layout.settings_quality_label,
                t.dim,
                DT_LEFT,
            );

            for (idx, &(preset, title, subtitle)) in PRESET_OPTIONS.iter().enumerate() {
                let rect = layout.settings_presets[idx];
                let selected = preset == current_preset;
                let title_rect = RECT {
                    left: rect.left + self.px(16),
                    top: rect.top + self.px(11),
                    right: rect.right - self.px(48),
                    bottom: rect.top + self.px(32),
                };
                let sub_rect = RECT {
                    left: rect.left + self.px(16),
                    top: rect.top + self.px(33),
                    right: rect.right - self.px(48),
                    bottom: rect.bottom - self.px(10),
                };
                SelectObject(dc, self.fonts.medium);
                label(
                    dc,
                    title,
                    title_rect,
                    if selected { t.accent } else { t.text },
                    DT_LEFT,
                );
                SelectObject(dc, self.fonts.small);
                label(dc, subtitle, sub_rect, t.muted, DT_LEFT);
            }

            SelectObject(dc, self.fonts.section);
            label(dc, "ЗВУК", layout.settings_sound_label, t.dim, DT_LEFT);

            let sound_title = RECT {
                left: layout.settings_sound.left + self.px(16),
                top: layout.settings_sound.top + self.px(13),
                right: layout.settings_sound.right - self.px(74),
                bottom: layout.settings_sound.top + self.px(34),
            };
            let sound_sub = RECT {
                left: layout.settings_sound.left + self.px(16),
                top: layout.settings_sound.top + self.px(35),
                right: layout.settings_sound.right - self.px(74),
                bottom: layout.settings_sound.bottom - self.px(12),
            };
            SelectObject(dc, self.fonts.medium);
            label(dc, "Передавать звук", sound_title, t.text, DT_LEFT);
            SelectObject(dc, self.fonts.small);
            label(
                dc,
                "Захват звука выбранного приложения или системного звука экрана",
                sound_sub,
                t.muted,
                DT_LEFT,
            );

            SelectObject(dc, self.fonts.regular);
            label(
                dc,
                &preset_full_summary(current_preset, sound_on),
                RECT {
                    left: layout.footer.left + self.px(20),
                    top: layout.footer.top,
                    right: layout.settings_done.left - self.px(16),
                    bottom: layout.footer.bottom,
                },
                t.muted,
                DT_LEFT,
            );

            SelectObject(dc, self.fonts.medium);
            label(dc, "Готово", layout.settings_done, t.ink, DT_CENTER);
        }
    }

    fn handle_key(&self, hwnd: HWND, vk: usize) {
        if self.settings_open.get() {
            match vk as u16 {
                VK_ESCAPE | VK_RETURN => self.set_settings_open(hwnd, false),
                VK_UP | VK_LEFT => {
                    let next = match self.fps.get() {
                        ScreenSharePreset::Fps15 => ScreenSharePreset::Fps60,
                        ScreenSharePreset::Fps30 => ScreenSharePreset::Fps15,
                        ScreenSharePreset::Fps60 => ScreenSharePreset::Fps30,
                    };
                    self.fps.set(next);
                    unsafe { InvalidateRect(hwnd, null_mut(), 0) };
                }
                VK_DOWN | VK_RIGHT => {
                    let next = match self.fps.get() {
                        ScreenSharePreset::Fps15 => ScreenSharePreset::Fps30,
                        ScreenSharePreset::Fps30 => ScreenSharePreset::Fps60,
                        ScreenSharePreset::Fps60 => ScreenSharePreset::Fps15,
                    };
                    self.fps.set(next);
                    unsafe { InvalidateRect(hwnd, null_mut(), 0) };
                }
                VK_SPACE => {
                    self.sound.set(!self.sound.get());
                    unsafe { InvalidateRect(hwnd, null_mut(), 0) };
                }
                _ => {}
            }
            return;
        }

        let count = self.current_entries().len();
        match vk as u16 {
            VK_ESCAPE => self.closing.set(true),
            VK_TAB => {
                let next = if self.current.get() == TAB_APPS {
                    TAB_SCREENS
                } else {
                    TAB_APPS
                };
                self.switch_tab(hwnd, next);
            }
            VK_RETURN | VK_SPACE => {
                if let Some(index) = self.focused_card.get().or((count > 0).then_some(0)) {
                    self.select_and_close(index);
                }
            }
            VK_LEFT | VK_RIGHT | VK_UP | VK_DOWN if count > 0 => {
                let current = self.focused_card.get().unwrap_or(0).min(count - 1);
                let next = match vk as u16 {
                    VK_LEFT => current.saturating_sub(1),
                    VK_RIGHT => (current + 1).min(count - 1),
                    VK_UP => current.saturating_sub(GRID_COLS),
                    VK_DOWN => (current + GRID_COLS).min(count - 1),
                    _ => current,
                };
                if next != current || self.focused_card.get().is_none() {
                    self.focused_card.set(Some(next));
                    self.ensure_card_visible(next);
                    unsafe {
                        self.sync_thumbnails(hwnd);
                        InvalidateRect(hwnd, null_mut(), 0);
                    }
                }
            }
            _ => {}
        }
    }
}

impl Drop for Dialog {
    fn drop(&mut self) {
        if !self.font_resource.is_null() {
            unsafe { RemoveFontMemResourceEx(self.font_resource) };
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct WindowCandidate {
    title: String,
    class_name: String,
    visible: bool,
    cloaked: bool,
    is_child: bool,
    is_tool_window: bool,
    is_app_window: bool,
    has_owner: bool,
    root_owner_visible: bool,
    is_root_owner_popup: bool,
    is_iconic: bool,
    width: i32,
    height: i32,
    is_picker: bool,
}

fn is_capturable_window(window: &WindowCandidate) -> bool {
    if window.title.trim().is_empty()
        || window.is_picker
        || !window.visible
        || window.cloaked
        || window.is_child
        || EXCLUDED_WINDOW_CLASSES.contains(&window.class_name.as_str())
    {
        return false;
    }
    if window.is_tool_window && !window.is_app_window {
        return false;
    }
    if window.has_owner
        && !window.is_app_window
        && (window.root_owner_visible || !window.is_root_owner_popup)
    {
        return false;
    }
    window.is_iconic || (window.width > 0 && window.height > 0)
}

unsafe fn window_class_name(hwnd: HWND) -> String {
    let mut buffer = [0u16; 256];
    let len = unsafe { GetClassNameW(hwnd, buffer.as_mut_ptr(), buffer.len() as i32) };
    if len <= 0 {
        return String::new();
    }
    String::from_utf16_lossy(&buffer[..len as usize])
}

unsafe fn last_active_visible_popup(root_owner: HWND) -> HWND {
    let mut walk = root_owner;
    for _ in 0..32 {
        let next = unsafe { GetLastActivePopup(walk) };
        if next.is_null() || next == walk {
            return next;
        }
        walk = next;
        if unsafe { IsWindowVisible(walk) } != 0 {
            return walk;
        }
    }
    walk
}

unsafe fn inspect_window(hwnd: HWND, title: String, picker_hwnd: Option<HWND>) -> WindowCandidate {
    let class_name = unsafe { window_class_name(hwnd) };
    let visible = unsafe { IsWindowVisible(hwnd) } != 0;
    let mut cloaked_value: u32 = 0;
    let cloaked_hr = unsafe {
        DwmGetWindowAttribute(
            hwnd,
            DWMWA_CLOAKED as _,
            (&raw mut cloaked_value).cast(),
            size_of::<u32>() as _,
        )
    };
    let cloaked = cloaked_hr >= 0 && cloaked_value != 0;
    let style = unsafe { GetWindowLongPtrW(hwnd, GWL_STYLE) } as u32;
    let ex_style = unsafe { GetWindowLongPtrW(hwnd, GWL_EXSTYLE) } as u32;
    let is_child = (style & WS_CHILD) != 0;
    let is_tool_window = (ex_style & WS_EX_TOOLWINDOW) != 0;
    let is_app_window = (ex_style & WS_EX_APPWINDOW) != 0;
    let owner = unsafe { GetWindow(hwnd, GW_OWNER) };
    let has_owner = !owner.is_null();
    let (root_owner_visible, is_root_owner_popup) = if has_owner {
        let root_owner = unsafe { GetAncestor(hwnd, GA_ROOTOWNER) };
        let root_owner = if root_owner.is_null() {
            owner
        } else {
            root_owner
        };
        let visible_root = !root_owner.is_null() && unsafe { IsWindowVisible(root_owner) } != 0;
        let popup = if root_owner.is_null() {
            null_mut()
        } else {
            unsafe { last_active_visible_popup(root_owner) }
        };
        (visible_root, popup == hwnd)
    } else {
        (false, false)
    };
    let is_iconic = unsafe { IsIconic(hwnd) } != 0;
    let (width, height) = if is_iconic {
        (0, 0)
    } else {
        let mut rect = RECT::default();
        let hr = unsafe {
            DwmGetWindowAttribute(
                hwnd,
                DWMWA_EXTENDED_FRAME_BOUNDS as _,
                (&raw mut rect).cast(),
                size_of::<RECT>() as _,
            )
        };
        let ok = if hr >= 0 {
            true
        } else {
            unsafe { GetWindowRect(hwnd, &mut rect) != 0 }
        };
        if ok {
            (rect.right - rect.left, rect.bottom - rect.top)
        } else {
            (0, 0)
        }
    };
    WindowCandidate {
        title,
        class_name,
        visible,
        cloaked,
        is_child,
        is_tool_window,
        is_app_window,
        has_owner,
        root_owner_visible,
        is_root_owner_popup,
        is_iconic,
        width,
        height,
        is_picker: picker_hwnd == Some(hwnd),
    }
}

unsafe fn font(height: i32, weight: i32, family: &str) -> HFONT {
    unsafe {
        CreateFontW(
            -height,
            0,
            0,
            0,
            weight,
            0,
            0,
            0,
            DEFAULT_CHARSET.into(),
            0,
            0,
            CLEARTYPE_QUALITY.into(),
            0,
            wide(family).as_ptr(),
        )
    }
}

unsafe fn label(dc: HDC, text: &str, mut rect: RECT, color: Color, flags: u32) {
    unsafe {
        SetBkMode(dc, TRANSPARENT as _);
        SetTextColor(dc, color.colorref());
        DrawTextW(
            dc,
            wide(text).as_ptr(),
            -1,
            &mut rect,
            flags | DT_SINGLELINE | DT_VCENTER | DT_END_ELLIPSIS | DT_NOPREFIX,
        );
    }
}

pub(super) fn pick(
    owner: usize,
    cancel: watch::Receiver<bool>,
    theme: PickerTheme,
    preferences: PickerPreferences,
) -> Result<Option<Selection>, &'static str> {
    let owner = owner as HWND;
    let windows: Vec<Entry> = Window::enumerate()
        .map_err(|_| CAPTURE_ERROR)?
        .into_iter()
        .filter_map(|window| {
            let name = window.title().ok()?;
            let hwnd = window.as_raw_hwnd();
            let candidate = unsafe { inspect_window(hwnd, name.clone(), None) };
            is_capturable_window(&candidate).then_some(())?;
            let icon = unsafe { query_window_icon(hwnd) };
            Some(Entry {
                source: Source::Window {
                    window,
                    pid: window.process_id().ok()?,
                },
                name,
                bitmap: null_mut(),
                bitmap_w: 0,
                bitmap_h: 0,
                icon,
                thumbnail: Cell::new(0),
                thumbnail_failed: Cell::new(false),
            })
        })
        .collect();

    let friendly_map = display_friendly_names();
    let raw_monitors = Monitor::enumerate().map_err(|_| CAPTURE_ERROR)?;
    let monitor_meta: Vec<(Option<String>, u32, u32)> = raw_monitors
        .iter()
        .map(|&monitor| {
            let friendly =
                monitor_gdi_name(monitor).and_then(|gdi| friendly_map.get(&gdi).cloned());
            (
                friendly,
                monitor.width().unwrap_or_default(),
                monitor.height().unwrap_or_default(),
            )
        })
        .collect();
    let monitor_names = format_monitor_names(&monitor_meta);
    let monitors: Vec<Entry> = raw_monitors
        .into_iter()
        .zip(monitor_names)
        .map(|(monitor, name)| {
            let (bitmap, bitmap_w, bitmap_h) = unsafe { monitor_preview(monitor) };
            Entry {
                source: Source::Monitor(monitor),
                name,
                bitmap,
                bitmap_w,
                bitmap_h,
                icon: null_mut(),
                thumbnail: Cell::new(0),
                thumbnail_failed: Cell::new(false),
            }
        })
        .collect();

    let initial_tab = if windows.is_empty() && !monitors.is_empty() {
        TAB_SCREENS
    } else {
        TAB_APPS
    };
    let initial_focus = (!if initial_tab == TAB_APPS {
        &windows
    } else {
        &monitors
    }
    .is_empty())
    .then_some(0);

    unsafe {
        let class = wide("XeoncraftScreenSharePicker");
        let instance = GetModuleHandleW(null_mut());
        static REGISTERED: OnceLock<bool> = OnceLock::new();
        if !REGISTERED.get_or_init(|| {
            RegisterClassW(&WNDCLASSW {
                lpfnWndProc: Some(window_proc),
                hInstance: instance,
                lpszClassName: class.as_ptr(),
                hCursor: LoadCursorW(null_mut(), IDC_ARROW),
                ..Default::default()
            }) != 0
        }) {
            return Err(CAPTURE_ERROR);
        }
        let (font_resource, family) = match theme.font_family {
            PickerFontFamily::Golos => {
                let font_data = include_bytes!("../../../ui/src/assets/golos-text.ttf");
                let mut font_count = 0;
                let resource = AddFontMemResourceEx(
                    font_data.as_ptr().cast(),
                    font_data.len() as u32,
                    std::ptr::null(),
                    &raw mut font_count,
                );
                let name = if resource.is_null() {
                    "Segoe UI"
                } else {
                    "Golos Text"
                };
                (resource, name)
            }
            PickerFontFamily::Mono => (null_mut(), "Consolas"),
            PickerFontFamily::System => (null_mut(), "Segoe UI"),
        };
        let dpi = GetDpiForWindow(owner).max(96) as i32;
        let fonts = Fonts {
            regular: font(scale_px(14, dpi), 400, family),
            medium: font(scale_px(14, dpi), 500, family),
            semibold: font(scale_px(16, dpi), 600, family),
            small: font(scale_px(12, dpi), 400, family),
            section: font(scale_px(11, dpi), 600, family),
        };
        let dialog = Dialog {
            tabs: [windows, monitors],
            current: Cell::new(initial_tab),
            scroll_y: Cell::new(0),
            hovered: Cell::new(None),
            pressed: Cell::new(None),
            focused_card: Cell::new(initial_focus),
            settings_open: Cell::new(false),
            dragging_scroll: Cell::new(None),
            tracking_mouse: Cell::new(false),
            fonts,
            font_resource,
            buffer: RefCell::new(None),
            result: RefCell::new(None),
            closing: Cell::new(false),
            sound: Cell::new(preferences.sound),
            fps: Cell::new(preferences.preset),
            dpi,
            theme,
        };
        let style = WS_CAPTION | WS_SYSMENU;
        let mut rect = dialog.layout().client;
        AdjustWindowRectExForDpi(&mut rect, style, 0, WS_EX_DLGMODALFRAME, dialog.dpi as _);
        let mut owner_rect = RECT::default();
        GetWindowRect(owner, &mut owner_rect);
        let (width, height) = (rect.right - rect.left, rect.bottom - rect.top);
        let monitor = MonitorFromWindow(owner, MONITOR_DEFAULTTONEAREST);
        let mut work = MONITORINFO {
            cbSize: size_of::<MONITORINFO>() as _,
            ..Default::default()
        };
        GetMonitorInfoW(monitor, &mut work);
        let x = ((owner_rect.left + owner_rect.right - width) / 2).clamp(
            work.rcWork.left,
            (work.rcWork.right - width).max(work.rcWork.left),
        );
        let y = ((owner_rect.top + owner_rect.bottom - height) / 2).clamp(
            work.rcWork.top,
            (work.rcWork.bottom - height).max(work.rcWork.top),
        );
        let hwnd = CreateWindowExW(
            WS_EX_DLGMODALFRAME,
            class.as_ptr(),
            wide(WINDOW_TITLE).as_ptr(),
            style,
            x,
            y,
            width,
            height,
            owner,
            null_mut(),
            instance,
            (&raw const dialog).cast(),
        );
        if hwnd.is_null() {
            return Err(CAPTURE_ERROR);
        }
        let dark: i32 = i32::from(dialog.theme.dark);
        DwmSetWindowAttribute(
            hwnd,
            DWMWA_USE_IMMERSIVE_DARK_MODE as _,
            (&raw const dark).cast(),
            size_of::<i32>() as _,
        );
        let caption_color = dialog.theme.bar.colorref();
        DwmSetWindowAttribute(
            hwnd,
            DWMWA_CAPTION_COLOR as _,
            (&raw const caption_color).cast(),
            size_of::<u32>() as _,
        );
        let text_color = dialog.theme.text.colorref();
        DwmSetWindowAttribute(
            hwnd,
            DWMWA_TEXT_COLOR as _,
            (&raw const text_color).cast(),
            size_of::<u32>() as _,
        );
        let border_color = dialog.theme.border.colorref();
        DwmSetWindowAttribute(
            hwnd,
            DWMWA_BORDER_COLOR as _,
            (&raw const border_color).cast(),
            size_of::<u32>() as _,
        );
        // Keep the dialog itself out of a monitor stream where Windows supports it.
        SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE);
        let restore_owner = IsWindowEnabled(owner) != 0;
        if restore_owner {
            EnableWindow(owner, 0);
        }
        SetTimer(hwnd, 1, 100, None);
        dialog.sync_thumbnails(hwnd);
        ShowWindow(hwnd, SW_SHOW);
        SetForegroundWindow(hwnd);
        SetFocus(hwnd);
        let mut msg = MSG::default();
        while IsWindow(hwnd) != 0
            && !dialog.closing.get()
            && !*cancel.borrow()
            && GetMessageW(&mut msg, null_mut(), 0, 0) > 0
        {
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        if restore_owner {
            // The owner must be eligible for activation before the picker disappears.
            EnableWindow(owner, 1);
            if GetForegroundWindow() == hwnd {
                SetForegroundWindow(owner);
            }
        }
        if IsWindow(hwnd) != 0 {
            DestroyWindow(hwnd);
        }
        Ok(dialog
            .result
            .borrow_mut()
            .take()
            .filter(|_| !*cancel.borrow()))
    }
}

fn mouse_pos(lparam: LPARAM) -> (i32, i32) {
    ((lparam as i16) as i32, ((lparam >> 16) as i16) as i32)
}

unsafe extern "system" fn window_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    if msg == WM_NCCREATE {
        let create = unsafe { &*(lparam as *const CREATESTRUCTW) };
        unsafe { SetWindowLongPtrW(hwnd, GWLP_USERDATA, create.lpCreateParams as isize) };
    }
    let Some(dialog) =
        (unsafe { (GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *const Dialog).as_ref() })
    else {
        return unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) };
    };

    match msg {
        WM_ERASEBKGND => 1,
        WM_PAINT => {
            unsafe { dialog.paint(hwnd) };
            0
        }
        WM_SETCURSOR => {
            if (lparam as u16) as u32 == HTCLIENT && dialog.hovered.get().is_some() {
                unsafe { SetCursor(LoadCursorW(null_mut(), IDC_HAND)) };
                return 1;
            }
            unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) }
        }
        WM_MOUSEMOVE => {
            if !dialog.tracking_mouse.get() {
                let mut tme = TRACKMOUSEEVENT {
                    cbSize: size_of::<TRACKMOUSEEVENT>() as u32,
                    dwFlags: TME_LEAVE,
                    hwndTrack: hwnd,
                    dwHoverTime: 0,
                };
                if unsafe { TrackMouseEvent(&mut tme) } != 0 {
                    dialog.tracking_mouse.set(true);
                }
            }
            let (x, y) = mouse_pos(lparam);
            let layout = dialog.layout();
            if let Some((start_y, start_scroll)) = dialog.dragging_scroll.get() {
                let count = dialog.current_entries().len();
                let max_s = max_scroll(&layout, dialog.dpi, count);
                if let Some(thumb) = scrollbar_thumb_rect(&layout, dialog.dpi, count, start_scroll)
                {
                    let track_h = layout.scrollbar_track.bottom - layout.scrollbar_track.top;
                    let thumb_h = thumb.bottom - thumb.top;
                    let travel = (track_h - thumb_h).max(1);
                    let delta_y = y - start_y;
                    let next =
                        start_scroll + ((delta_y as i64 * max_s as i64) / travel as i64) as i32;
                    let prev = dialog.scroll_y.get();
                    if dialog.clamp_scroll(next) != prev {
                        unsafe {
                            dialog.sync_thumbnails(hwnd);
                            InvalidateRect(hwnd, null_mut(), 0);
                        }
                    }
                }
                return 0;
            }
            let next = hit_test(
                &layout,
                dialog.dpi,
                dialog.settings_open.get(),
                dialog.current_entries().len(),
                dialog.scroll_y.get(),
                x,
                y,
            );
            if next != dialog.hovered.get() {
                dialog.hovered.set(next);
                if let Some(HitTarget::Card(idx)) = next {
                    dialog.focused_card.set(Some(idx));
                }
                unsafe { InvalidateRect(hwnd, null_mut(), 0) };
            }
            0
        }
        WM_MOUSELEAVE => {
            dialog.tracking_mouse.set(false);
            if dialog.hovered.replace(None).is_some() {
                unsafe { InvalidateRect(hwnd, null_mut(), 0) };
            }
            0
        }
        WM_LBUTTONDOWN => {
            unsafe { SetFocus(hwnd) };
            let (x, y) = mouse_pos(lparam);
            let layout = dialog.layout();
            let count = dialog.current_entries().len();
            let scroll_y = dialog.scroll_y.get();
            let target = hit_test(
                &layout,
                dialog.dpi,
                dialog.settings_open.get(),
                count,
                scroll_y,
                x,
                y,
            );
            match target {
                Some(HitTarget::ScrollbarThumb) => {
                    dialog.dragging_scroll.set(Some((y, scroll_y)));
                    dialog.pressed.set(None);
                    unsafe {
                        SetCapture(hwnd);
                        InvalidateRect(hwnd, null_mut(), 0);
                    }
                }
                Some(HitTarget::ScrollbarTrack) => {
                    let viewport_h = layout.grid_viewport.bottom - layout.grid_viewport.top;
                    let next = if let Some(thumb) =
                        scrollbar_thumb_rect(&layout, dialog.dpi, count, scroll_y)
                    {
                        if y < thumb.top {
                            scroll_y - viewport_h
                        } else {
                            scroll_y + viewport_h
                        }
                    } else {
                        scroll_y
                    };
                    if dialog.clamp_scroll(next) != scroll_y {
                        unsafe {
                            dialog.sync_thumbnails(hwnd);
                            InvalidateRect(hwnd, null_mut(), 0);
                        }
                    }
                }
                other => {
                    dialog.pressed.set(other);
                }
            }
            0
        }
        WM_LBUTTONUP => {
            if dialog.dragging_scroll.take().is_some() {
                unsafe {
                    ReleaseCapture();
                    InvalidateRect(hwnd, null_mut(), 0);
                }
                return 0;
            }
            let pressed = dialog.pressed.take();
            let (x, y) = mouse_pos(lparam);
            let target = hit_test(
                &dialog.layout(),
                dialog.dpi,
                dialog.settings_open.get(),
                dialog.current_entries().len(),
                dialog.scroll_y.get(),
                x,
                y,
            );
            if pressed.is_some() && pressed == target {
                match target {
                    Some(HitTarget::Tab(tab)) => dialog.switch_tab(hwnd, tab),
                    Some(HitTarget::Card(idx)) => dialog.select_and_close(idx),
                    Some(HitTarget::FooterSound) | Some(HitTarget::SettingsSound) => {
                        dialog.sound.set(!dialog.sound.get());
                        unsafe { InvalidateRect(hwnd, null_mut(), 0) };
                    }
                    Some(HitTarget::FooterSettings) => dialog.set_settings_open(hwnd, true),
                    Some(HitTarget::SettingsBack) | Some(HitTarget::SettingsDone) => {
                        dialog.set_settings_open(hwnd, false);
                    }
                    Some(HitTarget::SettingsPreset(idx)) => {
                        if let Some(&(preset, _, _)) = PRESET_OPTIONS.get(idx) {
                            dialog.fps.set(preset);
                            unsafe { InvalidateRect(hwnd, null_mut(), 0) };
                        }
                    }
                    _ => {}
                }
            }
            0
        }
        WM_CAPTURECHANGED => {
            if dialog.dragging_scroll.take().is_some() {
                unsafe { InvalidateRect(hwnd, null_mut(), 0) };
            }
            0
        }
        WM_MOUSEWHEEL => {
            if dialog.settings_open.get() {
                return 0;
            }
            let delta = ((wparam >> 16) as i16) as i32;
            let step = -(delta * dialog.px(60)) / 120;
            let prev = dialog.scroll_y.get();
            if dialog.clamp_scroll(prev + step) != prev {
                let mut pt = Default::default();
                if unsafe { GetCursorPos(&mut pt) } != 0
                    && unsafe { ScreenToClient(hwnd, &mut pt) } != 0
                {
                    dialog.hovered.set(hit_test(
                        &dialog.layout(),
                        dialog.dpi,
                        false,
                        dialog.current_entries().len(),
                        dialog.scroll_y.get(),
                        pt.x,
                        pt.y,
                    ));
                }
                unsafe {
                    dialog.sync_thumbnails(hwnd);
                    InvalidateRect(hwnd, null_mut(), 0);
                }
            }
            0
        }
        WM_KEYDOWN => {
            dialog.handle_key(hwnd, wparam);
            0
        }
        WM_CLOSE => {
            dialog.closing.set(true);
            0
        }
        WM_DESTROY => {
            unsafe { dialog.unregister_all_thumbnails() };
            0
        }
        WM_NCDESTROY => {
            unsafe { SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0) };
            unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) }
        }
        _ => unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn base_window() -> WindowCandidate {
        WindowCandidate {
            title: "Firefox".to_owned(),
            class_name: "MozillaWindowClass".to_owned(),
            visible: true,
            cloaked: false,
            is_child: false,
            is_tool_window: false,
            is_app_window: false,
            has_owner: false,
            root_owner_visible: false,
            is_root_owner_popup: false,
            is_iconic: false,
            width: 1280,
            height: 720,
            is_picker: false,
        }
    }

    #[test]
    fn filters_cloaked_and_core_window_uwp_duplicates() {
        let cloaked_settings = WindowCandidate {
            title: "Настройки".to_owned(),
            class_name: "ApplicationFrameWindow".to_owned(),
            cloaked: true,
            ..base_window()
        };
        assert!(!is_capturable_window(&cloaked_settings));

        let cloaked_text_input = WindowCandidate {
            title: "Интерфейс ввода Windows".to_owned(),
            class_name: "Windows.UI.Core.CoreWindow".to_owned(),
            cloaked: true,
            ..base_window()
        };
        assert!(!is_capturable_window(&cloaked_text_input));

        let open_uwp_frame = WindowCandidate {
            title: "Настройки".to_owned(),
            class_name: "ApplicationFrameWindow".to_owned(),
            ..base_window()
        };
        assert!(is_capturable_window(&open_uwp_frame));

        let open_uwp_core = WindowCandidate {
            title: "Настройки".to_owned(),
            class_name: "Windows.UI.Core.CoreWindow".to_owned(),
            ..base_window()
        };
        assert!(!is_capturable_window(&open_uwp_core));

        let open_calc = WindowCandidate {
            title: "Калькулятор".to_owned(),
            class_name: "ApplicationFrameWindow".to_owned(),
            ..base_window()
        };
        assert!(is_capturable_window(&open_calc));
    }

    #[test]
    fn keeps_regular_and_minimized_user_windows_and_rejects_shell_and_picker() {
        for (title, class_name) in [
            ("Google Chrome", "Chrome_WidgetWin_1"),
            ("Visual Studio Code", "Chrome_WidgetWin_1"),
            ("Counter-Strike 2", "SDL_app"),
            ("VLC", "Qt5QWindowIcon"),
        ] {
            let candidate = WindowCandidate {
                title: title.to_owned(),
                class_name: class_name.to_owned(),
                ..base_window()
            };
            assert!(is_capturable_window(&candidate), "expected {title} kept");
        }

        let minimized = WindowCandidate {
            title: "Discord".to_owned(),
            is_iconic: true,
            width: 0,
            height: 0,
            ..base_window()
        };
        assert!(is_capturable_window(&minimized));

        for shell_class in [
            "Progman",
            "WorkerW",
            "Shell_TrayWnd",
            "Shell_SecondaryTrayWnd",
            "DummyDWMListenerWindow",
            "EdgeUiInputTopWndClass",
            "Button",
        ] {
            let candidate = WindowCandidate {
                class_name: shell_class.to_owned(),
                ..base_window()
            };
            assert!(
                !is_capturable_window(&candidate),
                "expected {shell_class} rejected"
            );
        }

        assert!(!is_capturable_window(&WindowCandidate {
            is_picker: true,
            ..base_window()
        }));
        assert!(!is_capturable_window(&WindowCandidate {
            title: "   ".to_owned(),
            ..base_window()
        }));
        assert!(!is_capturable_window(&WindowCandidate {
            visible: false,
            ..base_window()
        }));
        assert!(!is_capturable_window(&WindowCandidate {
            is_child: true,
            ..base_window()
        }));
        assert!(!is_capturable_window(&WindowCandidate {
            width: 0,
            height: 0,
            ..base_window()
        }));
    }

    #[test]
    fn enforces_alt_tab_tool_and_owner_rules() {
        assert!(!is_capturable_window(&WindowCandidate {
            is_tool_window: true,
            ..base_window()
        }));
        assert!(is_capturable_window(&WindowCandidate {
            is_tool_window: true,
            is_app_window: true,
            ..base_window()
        }));

        // Owned dialog of a visible parent window is excluded unless WS_EX_APPWINDOW is set.
        assert!(!is_capturable_window(&WindowCandidate {
            has_owner: true,
            root_owner_visible: true,
            is_root_owner_popup: true,
            ..base_window()
        }));
        assert!(is_capturable_window(&WindowCandidate {
            has_owner: true,
            root_owner_visible: true,
            is_root_owner_popup: false,
            is_app_window: true,
            ..base_window()
        }));

        // Owned main window whose root owner is hidden is kept if it is the active visible popup.
        assert!(is_capturable_window(&WindowCandidate {
            has_owner: true,
            root_owner_visible: false,
            is_root_owner_popup: true,
            ..base_window()
        }));
        assert!(!is_capturable_window(&WindowCandidate {
            has_owner: true,
            root_owner_visible: false,
            is_root_owner_popup: false,
            ..base_window()
        }));
    }

    #[test]
    fn picker_layout_scales_cleanly_in_grid_and_settings_views() {
        let overlaps = |a: RECT, b: RECT| {
            a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom
        };

        for dpi in [96, 120, 144, 192] {
            let layout = picker_layout(dpi);

            let check_bounds = |boxes: &[(&str, RECT)]| {
                for &(name, rect) in boxes {
                    assert!(rect.right > rect.left, "{name} width invalid at dpi {dpi}");
                    assert!(rect.bottom > rect.top, "{name} height invalid at dpi {dpi}");
                    assert!(
                        rect.left >= layout.client.left
                            && rect.top >= layout.client.top
                            && rect.right <= layout.client.right
                            && rect.bottom <= layout.client.bottom,
                        "{name} out of bounds at dpi {dpi}"
                    );
                }
                for i in 0..boxes.len() {
                    for j in (i + 1)..boxes.len() {
                        assert!(
                            !overlaps(boxes[i].1, boxes[j].1),
                            "{} overlaps {} at dpi {dpi}",
                            boxes[i].0,
                            boxes[j].0
                        );
                    }
                }
            };

            check_bounds(&[
                ("apps_tab", layout.apps_tab),
                ("screens_tab", layout.screens_tab),
                ("grid_viewport", layout.grid_viewport),
                ("footer_info_title", layout.footer_info_title),
                ("footer_info_sub", layout.footer_info_sub),
                ("footer_sound", layout.footer_sound),
                ("footer_settings", layout.footer_settings),
            ]);

            check_bounds(&[
                ("settings_back", layout.settings_back),
                ("settings_heading", layout.settings_heading),
                ("settings_quality_label", layout.settings_quality_label),
                ("settings_preset_0", layout.settings_presets[0]),
                ("settings_preset_1", layout.settings_presets[1]),
                ("settings_preset_2", layout.settings_presets[2]),
                ("settings_sound_label", layout.settings_sound_label),
                ("settings_sound", layout.settings_sound),
                ("settings_done", layout.settings_done),
            ]);

            assert!(rect_contains(
                layout.tab_bar,
                layout.apps_tab.left,
                layout.apps_tab.top
            ));
            assert!(rect_contains(
                layout.tab_bar,
                layout.screens_tab.right - 1,
                layout.screens_tab.bottom - 1
            ));
            assert!(rect_contains(
                layout.footer,
                layout.footer_sound.left,
                layout.footer_sound.top
            ));
            assert!(rect_contains(
                layout.footer,
                layout.footer_settings.right - 1,
                layout.footer_settings.bottom - 1
            ));
        }
    }

    #[test]
    fn grid_cards_are_two_column_16_by_9_and_scroll_accurately() {
        let layout = picker_layout(96);
        let cards: Vec<CardRect> = (0..6)
            .map(|idx| grid_card_rect(&layout, 96, idx, 0))
            .collect();

        for (i, card) in cards.iter().enumerate() {
            let tw = card.thumb.right - card.thumb.left;
            let th = card.thumb.bottom - card.thumb.top;
            let ratio = f64::from(tw) / f64::from(th);
            assert!(
                (ratio - 16.0 / 9.0).abs() < 0.02,
                "card {i} thumb ratio {ratio} not close to 16:9"
            );
            for (j, other) in cards.iter().enumerate() {
                if i == j {
                    continue;
                }
                let overlap = card.card.left < other.card.right
                    && other.card.left < card.card.right
                    && card.card.top < other.card.bottom
                    && other.card.top < card.card.bottom;
                assert!(!overlap, "card {i} overlaps card {j}");
            }
        }

        assert_eq!(max_scroll(&layout, 96, 0), 0);
        assert_eq!(max_scroll(&layout, 96, 1), 0);
        assert_eq!(max_scroll(&layout, 96, 2), 0);
        assert!(max_scroll(&layout, 96, 3) > 0);
        assert_eq!(max_scroll(&layout, 96, 3), max_scroll(&layout, 96, 4));
        assert!(max_scroll(&layout, 96, 5) > max_scroll(&layout, 96, 4));
        assert!(max_scroll(&layout, 96, 10) > max_scroll(&layout, 96, 5));
        assert!(scrollbar_thumb_rect(&layout, 96, 2, 0).is_none());
        let thumb_top = scrollbar_thumb_rect(&layout, 96, 10, 0).unwrap();
        let max_s = max_scroll(&layout, 96, 10);
        let thumb_bot = scrollbar_thumb_rect(&layout, 96, 10, max_s).unwrap();
        assert_eq!(thumb_top.top, layout.scrollbar_track.top);
        assert_eq!(thumb_bot.bottom, layout.scrollbar_track.bottom);
    }

    #[test]
    fn clip_thumbnail_rects_handles_full_partial_and_offscreen() {
        let viewport = RECT {
            left: 20,
            top: 100,
            right: 740,
            bottom: 400,
        };
        let full = RECT {
            left: 40,
            top: 120,
            right: 360,
            bottom: 300,
        };
        let (dst, src) = clip_thumbnail_rects(full, viewport, 1920, 1080).unwrap();
        assert_eq!(
            (dst.left, dst.top, dst.right, dst.bottom),
            (full.left, full.top, full.right, full.bottom)
        );
        assert_eq!(
            (src.left, src.top, src.right, src.bottom),
            (0, 0, 1920, 1080)
        );

        let top_clipped = RECT {
            left: 40,
            top: 10,
            right: 360,
            bottom: 190,
        };
        let (dst, src) = clip_thumbnail_rects(top_clipped, viewport, 1920, 1080).unwrap();
        assert_eq!(dst.top, 100);
        assert_eq!(dst.bottom, 190);
        assert_eq!(src.top, 540);
        assert_eq!(src.bottom, 1080);

        let bot_clipped = RECT {
            left: 40,
            top: 310,
            right: 360,
            bottom: 490,
        };
        let (dst, src) = clip_thumbnail_rects(bot_clipped, viewport, 1920, 1080).unwrap();
        assert_eq!(dst.top, 310);
        assert_eq!(dst.bottom, 400);
        assert_eq!(src.top, 0);
        assert_eq!(src.bottom, 540);

        let offscreen = RECT {
            left: 40,
            top: 410,
            right: 360,
            bottom: 590,
        };
        assert!(clip_thumbnail_rects(offscreen, viewport, 1920, 1080).is_none());
    }

    #[test]
    fn format_monitor_names_prefers_friendly_and_disambiguates_duplicates() {
        let names = format_monitor_names(&[
            (Some("Mi Monitor".to_owned()), 1920, 1080),
            (None, 2560, 1440),
            (Some("  DELL U2720Q  ".to_owned()), 3840, 2160),
            (Some("Mi Monitor".to_owned()), 1920, 1080),
            (Some("   ".to_owned()), 1280, 720),
        ]);
        assert_eq!(
            names,
            vec![
                "Mi Monitor (1)",
                "Экран 2 · 2560 × 1440",
                "DELL U2720Q",
                "Mi Monitor (2)",
                "Экран 5 · 1280 × 720",
            ]
        );
    }

    #[test]
    fn preset_summaries_and_hit_testing_match_controls() {
        assert_eq!(ScreenSharePreset::default(), ScreenSharePreset::Fps30);
        assert_eq!(preset_title(ScreenSharePreset::Fps15), "Чёткий текст");
        assert_eq!(preset_title(ScreenSharePreset::Fps30), "Стандарт");
        assert_eq!(preset_title(ScreenSharePreset::Fps60), "Плавное видео");
        assert_eq!(
            preset_summary(ScreenSharePreset::Fps30, false),
            "1080p · 30 fps · Без звука"
        );
        assert_eq!(
            preset_summary(ScreenSharePreset::Fps60, true),
            "1080p · 60 fps · Со звуком"
        );

        let layout = picker_layout(96);
        assert_eq!(
            hit_test(
                &layout,
                96,
                false,
                4,
                0,
                layout.apps_tab.left + 4,
                layout.apps_tab.top + 4
            ),
            Some(HitTarget::Tab(TAB_APPS))
        );
        assert_eq!(
            hit_test(
                &layout,
                96,
                false,
                4,
                0,
                layout.screens_tab.left + 4,
                layout.screens_tab.top + 4
            ),
            Some(HitTarget::Tab(TAB_SCREENS))
        );
        let card2 = grid_card_rect(&layout, 96, 2, 0);
        assert_eq!(
            hit_test(
                &layout,
                96,
                false,
                4,
                0,
                card2.card.left + 10,
                card2.card.top + 10
            ),
            Some(HitTarget::Card(2))
        );
        assert_eq!(
            hit_test(
                &layout,
                96,
                false,
                4,
                0,
                layout.footer_sound.left + 4,
                layout.footer_sound.top + 4
            ),
            Some(HitTarget::FooterSound)
        );
        assert_eq!(
            hit_test(
                &layout,
                96,
                false,
                4,
                0,
                layout.footer_settings.left + 4,
                layout.footer_settings.top + 4
            ),
            Some(HitTarget::FooterSettings)
        );
        assert_eq!(
            hit_test(
                &layout,
                96,
                true,
                4,
                0,
                layout.settings_back.left + 4,
                layout.settings_back.top + 4
            ),
            Some(HitTarget::SettingsBack)
        );
        assert_eq!(
            hit_test(
                &layout,
                96,
                true,
                4,
                0,
                layout.settings_presets[1].left + 10,
                layout.settings_presets[1].top + 10
            ),
            Some(HitTarget::SettingsPreset(1))
        );
        assert_eq!(
            hit_test(
                &layout,
                96,
                true,
                4,
                0,
                layout.settings_sound.left + 10,
                layout.settings_sound.top + 10
            ),
            Some(HitTarget::SettingsSound)
        );
        assert_eq!(
            hit_test(
                &layout,
                96,
                true,
                4,
                0,
                layout.settings_done.left + 10,
                layout.settings_done.top + 10
            ),
            Some(HitTarget::SettingsDone)
        );
    }

    #[test]
    fn picker_theme_from_dto_parses_custom_and_falls_back_on_invalid_hex() {
        let default = PickerTheme::default();
        assert_eq!(PickerTheme::from_dto(None), default);

        let dto = ScreenSharePickerTheme {
            dark: false,
            bg: " #f5f7f4 ".to_owned(),
            bar: "invalid".to_owned(),
            sidebar: "eaegec".to_owned(),
            surface: "#ffffff".to_owned(),
            raised: "#e2e8e0".to_owned(),
            border: "#cdd6cb".to_owned(),
            selected: "#d9ead3".to_owned(),
            selected_border: "#93c47d".to_owned(),
            accent: "#2d6a32".to_owned(),
            accent_hover: "#245728".to_owned(),
            ink: "#ffffff".to_owned(),
            text: "#182018".to_owned(),
            body: "#283328".to_owned(),
            muted: "#4f5e4f".to_owned(),
            dim: "#6b786b".to_owned(),
            radius_control: 0,
            radius_panel: 99,
            radius_card: 18,
            font_family: "jetbrains-mono".to_owned(),
        };
        let theme = PickerTheme::from_dto(Some(dto));
        assert!(!theme.dark);
        assert_eq!(theme.bg, Color::new(0xf5, 0xf7, 0xf4));
        assert_eq!(theme.bar, default.bar);
        assert_eq!(theme.sidebar, default.sidebar);
        assert_eq!(theme.accent, Color::new(0x2d, 0x6a, 0x32));
        assert_eq!(theme.accent_hover, Color::new(0x24, 0x57, 0x28));
        assert_eq!(theme.radius_control, 2);
        assert_eq!(theme.radius_panel, 20);
        assert_eq!(theme.radius_card, 18);
        assert_eq!(theme.font_family, PickerFontFamily::Mono);
        assert_eq!(theme.thumb_outer_radius(), 16);
        assert_eq!(theme.thumb_inner_radius(), 13);

        let system_theme = PickerTheme::from_dto(Some(ScreenSharePickerTheme {
            font_family: "inter".to_owned(),
            ..sample_dto()
        }));
        assert_eq!(system_theme.font_family, PickerFontFamily::System);

        let unknown_font_theme = PickerTheme::from_dto(Some(ScreenSharePickerTheme {
            font_family: "unknown-font".to_owned(),
            ..sample_dto()
        }));
        assert_eq!(unknown_font_theme.font_family, PickerFontFamily::Golos);
    }

    fn sample_dto() -> ScreenSharePickerTheme {
        ScreenSharePickerTheme {
            dark: true,
            bg: "#141916".to_owned(),
            bar: "#161d18".to_owned(),
            sidebar: "#101512".to_owned(),
            surface: "#1b241e".to_owned(),
            raised: "#202a22".to_owned(),
            border: "#2b352d".to_owned(),
            selected: "#283721".to_owned(),
            selected_border: "#3a5232".to_owned(),
            accent: "#d0f789".to_owned(),
            accent_hover: "#daf9a1".to_owned(),
            ink: "#172112".to_owned(),
            text: "#f2f5ef".to_owned(),
            body: "#d4dfd4".to_owned(),
            muted: "#a5b0a5".to_owned(),
            dim: "#95a599".to_owned(),
            radius_control: 8,
            radius_panel: 11,
            radius_card: 12,
            font_family: "golos".to_owned(),
        }
    }

    #[test]
    fn picker_theme_hover_shift_brightens_dark_and_darkens_light() {
        let base = Color::new(100, 110, 120);
        let dark_theme = PickerTheme {
            dark: true,
            ..PickerTheme::default()
        };
        let light_theme = PickerTheme {
            dark: false,
            ..PickerTheme::default()
        };
        assert_eq!(dark_theme.hover_shift(base, 12), Color::new(112, 122, 132));
        assert_eq!(light_theme.hover_shift(base, 12), Color::new(88, 98, 108));
    }
}
