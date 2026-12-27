use super::{
    CardRect, FormattedNotification, MAX_OPACITY, MAX_WIDTH, MIN_OPACITY, MIN_WIDTH, WorkArea,
    compute_stack_rects, eviction_count,
};
use protocol::native::{
    NotificationAnimation, NotificationAvatarShape, NotificationCategory,
    NotificationChannelTarget, NotificationLayout, NotificationMonitor, NotificationPosition,
    NotificationTheme, OPEN_NOTIFICATION_CHANNEL_EVENT,
};
use std::{
    cell::RefCell,
    collections::VecDeque,
    mem::size_of,
    ptr::null_mut,
    rc::Rc,
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicIsize, Ordering},
        mpsc,
    },
    thread::{self, JoinHandle},
    time::Instant,
};
use tauri::{AppHandle, Emitter, EventTarget};
use windows_sys::Win32::{
    Foundation::{HANDLE, HWND, LPARAM, LRESULT, POINT, RECT, SIZE, WPARAM},
    Graphics::Gdi::{
        AC_SRC_ALPHA, AC_SRC_OVER, ANTIALIASED_QUALITY, AddFontMemResourceEx, BI_RGB, BITMAPINFO,
        BITMAPINFOHEADER, BLENDFUNCTION, CreateCompatibleDC, CreateDIBSection, CreateFontW,
        DIB_RGB_COLORS, DT_CALCRECT, DT_END_ELLIPSIS, DT_LEFT, DT_NOPREFIX, DT_SINGLELINE, DT_TOP,
        DT_WORDBREAK, DeleteDC, DeleteObject, DrawTextW, GdiFlush, GetDC, GetMonitorInfoW, HBITMAP,
        HDC, HFONT, HGDIOBJ, MONITOR_DEFAULTTONEAREST, MONITOR_DEFAULTTOPRIMARY, MONITORINFO,
        MonitorFromPoint, MonitorFromWindow, ReleaseDC, RemoveFontMemResourceEx, SelectObject,
        SetBkMode, SetTextColor, TRANSPARENT,
    },
    System::LibraryLoader::GetModuleHandleW,
    UI::{
        Controls::WM_MOUSELEAVE,
        HiDpi::GetDpiForWindow,
        Input::KeyboardAndMouse::{TME_LEAVE, TRACKMOUSEEVENT, TrackMouseEvent},
        WindowsAndMessaging::{
            CREATESTRUCTW, CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW,
            GWLP_USERDATA, GetMessageW, GetWindowLongPtrW, HTCLIENT, HWND_MESSAGE, IDC_HAND,
            IsWindow, KillTimer, LoadCursorW, MA_NOACTIVATE, MSG, PostMessageW, PostQuitMessage,
            RegisterClassW, SW_SHOWNOACTIVATE, SetCursor, SetTimer, SetWindowLongPtrW, ShowWindow,
            TranslateMessage, ULW_ALPHA, UpdateLayeredWindow, WM_APP, WM_LBUTTONUP,
            WM_MOUSEACTIVATE, WM_MOUSEMOVE, WM_NCCREATE, WM_NCDESTROY, WM_RBUTTONUP, WM_SETCURSOR,
            WM_TIMER, WNDCLASSW, WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST,
            WS_POPUP,
        },
    },
};

const WM_APP_WAKE: u32 = WM_APP + 1;
const TIMER_TICK: usize = 1;
const TICK_INTERVAL_MS: u32 = 16;
const ENTER_DURATION_MS: f32 = 180.0;
const EXIT_DURATION_MS: f32 = 160.0;

const HOST_CLASS: &str = "XeoncraftNotificationHost";
const CARD_CLASS: &str = "XeoncraftNotificationCard";

// Matches ServerAvatar tones in apps/desktop/ui/src/style.css.
const AVATAR_TONES: [Rgb; 6] = [
    Rgb::new(47, 82, 57),
    Rgb::new(44, 71, 92),
    Rgb::new(82, 61, 46),
    Rgb::new(69, 54, 92),
    Rgb::new(43, 84, 82),
    Rgb::new(89, 54, 67),
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Rgb {
    r: u8,
    g: u8,
    b: u8,
}

impl Rgb {
    const fn new(r: u8, g: u8, b: u8) -> Self {
        Self { r, g, b }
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

    fn mix(self, other: Self, weight_self: f32) -> Self {
        let w = weight_self.clamp(0.0, 1.0);
        let inv = 1.0 - w;
        Self {
            r: (f32::from(self.r) * w + f32::from(other.r) * inv).round() as u8,
            g: (f32::from(self.g) * w + f32::from(other.g) * inv).round() as u8,
            b: (f32::from(self.b) * w + f32::from(other.b) * inv).round() as u8,
        }
    }
}

#[derive(Clone, Copy)]
enum FontFamily {
    Golos,
    Mono,
    System,
}

#[derive(Clone, Copy)]
struct ParsedTheme {
    dark: bool,
    surface: Rgb,
    raised: Rgb,
    border: Rgb,
    accent: Rgb,
    warning: Rgb,
    ink: Rgb,
    text: Rgb,
    body: Rgb,
    muted: Rgb,
    font_family: FontFamily,
    radius_card: i32,
    radius_control: i32,
    radius_badge: i32,
    avatar_shape: NotificationAvatarShape,
    layout: NotificationLayout,
    width_logical: i32,
    opacity: f32,
    accent_bar: bool,
    highlight_mentions: bool,
    show_avatar: bool,
    show_progress: bool,
    animation: NotificationAnimation,
    reduced_motion: bool,
}

impl ParsedTheme {
    fn from_dto(dto: &NotificationTheme) -> Self {
        let font_family = match dto.font_family.as_str() {
            "golos" => FontFamily::Golos,
            "jetbrains-mono" => FontFamily::Mono,
            _ => FontFamily::System,
        };
        Self {
            dark: dto.dark,
            surface: Rgb::parse_hex(&dto.surface).unwrap_or(Rgb::new(27, 36, 30)),
            raised: Rgb::parse_hex(&dto.raised).unwrap_or(Rgb::new(32, 42, 34)),
            border: Rgb::parse_hex(&dto.border).unwrap_or(Rgb::new(43, 53, 45)),
            accent: Rgb::parse_hex(&dto.accent).unwrap_or(Rgb::new(208, 247, 137)),
            warning: Rgb::parse_hex(&dto.warning).unwrap_or(Rgb::new(232, 189, 107)),
            ink: Rgb::parse_hex(&dto.ink).unwrap_or(Rgb::new(23, 33, 18)),
            text: Rgb::parse_hex(&dto.text).unwrap_or(Rgb::new(242, 245, 239)),
            body: Rgb::parse_hex(&dto.body).unwrap_or(Rgb::new(212, 223, 212)),
            muted: Rgb::parse_hex(&dto.muted).unwrap_or(Rgb::new(165, 176, 165)),
            font_family,
            radius_card: i32::from(dto.radius_card.clamp(4, 22)),
            radius_control: i32::from(dto.radius_control.clamp(2, 14)),
            radius_badge: i32::from(dto.radius_badge.clamp(2, 10)),
            avatar_shape: dto.avatar_shape,
            layout: dto.layout,
            width_logical: i32::from(dto.width.clamp(MIN_WIDTH, MAX_WIDTH)),
            opacity: f32::from(dto.opacity.clamp(MIN_OPACITY, MAX_OPACITY)) / 100.0,
            accent_bar: dto.accent_bar,
            highlight_mentions: dto.highlight_mentions,
            show_avatar: dto.show_avatar,
            show_progress: dto.show_progress,
            animation: dto.animation,
            reduced_motion: dto.reduced_motion,
        }
    }

    fn effective_animation(&self) -> NotificationAnimation {
        if self.reduced_motion {
            NotificationAnimation::None
        } else {
            self.animation
        }
    }

    fn font_name(&self, golos_loaded: bool) -> &'static str {
        match self.font_family {
            FontFamily::Golos if golos_loaded => "Golos Text",
            FontFamily::Mono => "Consolas",
            _ => "Segoe UI",
        }
    }
}

pub(super) struct DecodedAvatar {
    pub(super) width: u32,
    pub(super) height: u32,
    pub(super) rgba: Vec<u8>,
}

pub(super) struct ShowRequest {
    pub(super) channel_id: String,
    pub(super) message_id: Option<String>,
    pub(super) author_id: String,
    pub(super) category: NotificationCategory,
    pub(super) formatted: FormattedNotification,
    pub(super) position: NotificationPosition,
    pub(super) monitor: NotificationMonitor,
    pub(super) duration_ms: u32,
    pub(super) max_visible: u8,
    pub(super) theme: NotificationTheme,
    pub(super) avatar: Option<DecodedAvatar>,
    pub(super) shell_hwnd: isize,
}

enum HostCommand {
    Show(Box<ShowRequest>),
    DismissAll,
    Shutdown,
}

pub(super) struct Win32Host {
    queue: Arc<Mutex<VecDeque<HostCommand>>>,
    host_hwnd: Arc<AtomicIsize>,
    thread: Option<JoinHandle<()>>,
}

impl Win32Host {
    pub(super) fn start(app: AppHandle) -> Result<Self, ()> {
        let queue = Arc::new(Mutex::new(VecDeque::new()));
        let host_hwnd = Arc::new(AtomicIsize::new(0));
        let (ready_tx, ready_rx) = mpsc::sync_channel::<Result<(), ()>>(1);

        let thread_queue = Arc::clone(&queue);
        let thread_hwnd = Arc::clone(&host_hwnd);
        let handle = thread::Builder::new()
            .name("xeoncraft-notifications".to_owned())
            .spawn(move || {
                run_ui_thread(app, thread_queue, thread_hwnd, ready_tx);
            })
            .map_err(|_| ())?;

        match ready_rx.recv() {
            Ok(Ok(())) => Ok(Self {
                queue,
                host_hwnd,
                thread: Some(handle),
            }),
            _ => {
                let _ = handle.join();
                Err(())
            }
        }
    }

    pub(super) fn show(&self, request: ShowRequest) -> Result<(), ()> {
        self.enqueue(HostCommand::Show(Box::new(request)))
    }

    pub(super) fn dismiss_all(&self) {
        let _ = self.enqueue(HostCommand::DismissAll);
    }

    pub(super) fn shutdown(mut self) {
        let _ = self.enqueue(HostCommand::Shutdown);
        if let Some(handle) = self.thread.take() {
            let _ = handle.join();
        }
    }

    fn enqueue(&self, command: HostCommand) -> Result<(), ()> {
        let hwnd = self.host_hwnd.load(Ordering::Acquire);
        if hwnd == 0 {
            return Err(());
        }
        {
            let mut guard = self.queue.lock().unwrap_or_else(|err| err.into_inner());
            guard.push_back(command);
        }
        let posted = unsafe { PostMessageW(hwnd as HWND, WM_APP_WAKE, 0, 0) };
        if posted == 0 { Err(()) } else { Ok(()) }
    }
}

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

const fn scale_px(value: i32, dpi: i32) -> i32 {
    (value * dpi + 48) / 96
}

fn clamp_f32(value: f32) -> f32 {
    value.clamp(0.0, 1.0)
}

fn ease_out_cubic(t: f32) -> f32 {
    let u = 1.0 - clamp_f32(t);
    1.0 - u * u * u
}

fn round_rect_sdf(px: f32, py: f32, cx: f32, cy: f32, hw: f32, hh: f32, r: f32) -> f32 {
    let qx = (px - cx).abs() - (hw - r).max(0.0);
    let qy = (py - cy).abs() - (hh - r).max(0.0);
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

fn blend_premul(dst: u32, src_rgb: Rgb, src_alpha: f32) -> u32 {
    let sa = clamp_f32(src_alpha);
    if sa <= 0.0005 {
        return dst;
    }
    let inv = 1.0 - sa;
    let db = (dst & 0xFF) as f32 / 255.0;
    let dg = ((dst >> 8) & 0xFF) as f32 / 255.0;
    let dr = ((dst >> 16) & 0xFF) as f32 / 255.0;
    let da = ((dst >> 24) & 0xFF) as f32 / 255.0;

    let oa = sa + da * inv;
    let or = (f32::from(src_rgb.r) / 255.0) * sa + dr * inv;
    let og = (f32::from(src_rgb.g) / 255.0) * sa + dg * inv;
    let ob = (f32::from(src_rgb.b) / 255.0) * sa + db * inv;

    let a_u8 = (oa * 255.0 + 0.5).clamp(0.0, 255.0) as u32;
    let r_u8 = (or * 255.0 + 0.5).clamp(0.0, 255.0) as u32;
    let g_u8 = (og * 255.0 + 0.5).clamp(0.0, 255.0) as u32;
    let b_u8 = (ob * 255.0 + 0.5).clamp(0.0, 255.0) as u32;
    b_u8 | (g_u8 << 8) | (r_u8 << 16) | (a_u8 << 24)
}

struct DibSurface {
    dc: HDC,
    bitmap: HBITMAP,
    old_bitmap: HGDIOBJ,
    bits: *mut u32,
    width: i32,
    height: i32,
}

impl DibSurface {
    unsafe fn new(width: i32, height: i32) -> Option<Self> {
        let w = width.max(1);
        let h = height.max(1);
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
        bmi.bmiHeader.biWidth = w;
        bmi.bmiHeader.biHeight = -h;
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
            width: w,
            height: h,
        })
    }

    fn pixels_mut(&mut self) -> &mut [u32] {
        let len = (self.width as usize) * (self.height as usize);
        unsafe { std::slice::from_raw_parts_mut(self.bits, len) }
    }

    fn pixels(&self) -> &[u32] {
        let len = (self.width as usize) * (self.height as usize);
        unsafe { std::slice::from_raw_parts(self.bits, len) }
    }
}

impl Drop for DibSurface {
    fn drop(&mut self) {
        unsafe {
            SelectObject(self.dc, self.old_bitmap);
            DeleteObject(self.bitmap);
            DeleteDC(self.dc);
        }
    }
}

#[derive(Clone, Copy)]
struct CardSurfaceStyle {
    radius: f32,
    fill: Rgb,
    fill_alpha: f32,
    border: Rgb,
    border_alpha: f32,
    border_width: f32,
}

#[derive(Clone, Copy)]
struct StrokeStyle {
    thickness: f32,
    rgb: Rgb,
    alpha: f32,
}

#[derive(Clone, Copy)]
struct TextDrawStyle {
    font: HFONT,
    dst: RECT,
    rgb: Rgb,
    flags: u32,
    alpha: f32,
}

struct AlphaCanvas<'a> {
    pixels: &'a mut [u32],
    width: i32,
    height: i32,
}

impl<'a> AlphaCanvas<'a> {
    fn new(pixels: &'a mut [u32], width: i32, height: i32) -> Self {
        Self {
            pixels,
            width,
            height,
        }
    }

    fn clear(&mut self) {
        self.pixels.fill(0);
    }

    fn blend(&mut self, x: i32, y: i32, rgb: Rgb, alpha: f32) {
        if x < 0 || y < 0 || x >= self.width || y >= self.height {
            return;
        }
        let idx = y as usize * self.width as usize + x as usize;
        self.pixels[idx] = blend_premul(self.pixels[idx], rgb, alpha);
    }

    fn draw_shadow(&mut self, card: RECT, radius: f32, spread: f32, offset_y: f32, max_alpha: f32) {
        let hw = (card.right - card.left) as f32 * 0.5;
        let hh = (card.bottom - card.top) as f32 * 0.5;
        let cx = card.left as f32 + hw;
        let cy = card.top as f32 + hh + offset_y;
        let r = radius.min(hw).min(hh).max(0.0);
        let pad = spread.ceil() as i32 + 1;
        let x0 = (card.left - pad).max(0);
        let y0 = (card.top - pad).max(0);
        let x1 = (card.right + pad).min(self.width);
        let y1 = (card.bottom + pad + offset_y.ceil() as i32).min(self.height);
        for y in y0..y1 {
            let py = y as f32 + 0.5;
            for x in x0..x1 {
                let px = x as f32 + 0.5;
                let d = round_rect_sdf(px, py, cx, cy, hw, hh, r);
                if d >= spread {
                    continue;
                }
                let t = clamp_f32(1.0 - d.max(0.0) / spread);
                let alpha = t * t * max_alpha;
                let idx = y as usize * self.width as usize + x as usize;
                self.pixels[idx] = blend_premul(self.pixels[idx], Rgb::new(0, 0, 0), alpha);
            }
        }
    }

    fn draw_card_surface(&mut self, card: RECT, style: CardSurfaceStyle) {
        let hw = (card.right - card.left) as f32 * 0.5;
        let hh = (card.bottom - card.top) as f32 * 0.5;
        let cx = card.left as f32 + hw;
        let cy = card.top as f32 + hh;
        let r = style.radius.min(hw).min(hh).max(0.0);
        let x0 = (card.left - 1).max(0);
        let y0 = (card.top - 1).max(0);
        let x1 = (card.right + 1).min(self.width);
        let y1 = (card.bottom + 1).min(self.height);
        for y in y0..y1 {
            let py = y as f32 + 0.5;
            for x in x0..x1 {
                let px = x as f32 + 0.5;
                let d = round_rect_sdf(px, py, cx, cy, hw, hh, r);
                let outer = clamp_f32(0.5 - d);
                if outer <= 0.0 {
                    continue;
                }
                let inner = clamp_f32(0.5 - (d + style.border_width));
                let ring = (outer - inner).max(0.0);
                let idx = y as usize * self.width as usize + x as usize;
                let mut dst = self.pixels[idx];
                if inner > 0.0 {
                    dst = blend_premul(dst, style.fill, style.fill_alpha * inner);
                }
                if ring > 0.0 {
                    dst = blend_premul(dst, style.border, style.border_alpha * ring);
                }
                self.pixels[idx] = dst;
            }
        }
    }

    fn draw_card_clipped_rect(
        &mut self,
        card: RECT,
        card_radius: f32,
        rect: RECT,
        color: Rgb,
        alpha: f32,
    ) {
        let hw = (card.right - card.left) as f32 * 0.5;
        let hh = (card.bottom - card.top) as f32 * 0.5;
        let cx = card.left as f32 + hw;
        let cy = card.top as f32 + hh;
        let r = card_radius.min(hw).min(hh).max(0.0);
        let x0 = rect.left.max(card.left).max(0);
        let y0 = rect.top.max(card.top).max(0);
        let x1 = rect.right.min(card.right).min(self.width);
        let y1 = rect.bottom.min(card.bottom).min(self.height);
        for y in y0..y1 {
            let py = y as f32 + 0.5;
            for x in x0..x1 {
                let px = x as f32 + 0.5;
                let d = round_rect_sdf(px, py, cx, cy, hw, hh, r);
                let mask = clamp_f32(0.5 - (d + 1.0));
                if mask > 0.0 {
                    self.blend(x, y, color, alpha * mask);
                }
            }
        }
    }

    fn draw_round_rect(&mut self, rect: RECT, radius: f32, fill: Rgb, alpha: f32) {
        let hw = (rect.right - rect.left) as f32 * 0.5;
        let hh = (rect.bottom - rect.top) as f32 * 0.5;
        let cx = rect.left as f32 + hw;
        let cy = rect.top as f32 + hh;
        let r = radius.min(hw).min(hh).max(0.0);
        let x0 = (rect.left - 1).max(0);
        let y0 = (rect.top - 1).max(0);
        let x1 = (rect.right + 1).min(self.width);
        let y1 = (rect.bottom + 1).min(self.height);
        for y in y0..y1 {
            let py = y as f32 + 0.5;
            for x in x0..x1 {
                let px = x as f32 + 0.5;
                let d = round_rect_sdf(px, py, cx, cy, hw, hh, r);
                let mask = clamp_f32(0.5 - d);
                if mask > 0.0 {
                    self.blend(x, y, fill, alpha * mask);
                }
            }
        }
    }

    fn draw_avatar_image(&mut self, rect: RECT, radius: f32, avatar: &DecodedAvatar) {
        let dst_w = (rect.right - rect.left).max(1);
        let dst_h = (rect.bottom - rect.top).max(1);
        let hw = dst_w as f32 * 0.5;
        let hh = dst_h as f32 * 0.5;
        let cx = rect.left as f32 + hw;
        let cy = rect.top as f32 + hh;
        let r = radius.min(hw).min(hh).max(0.0);
        let src_w = avatar.width as f32;
        let src_h = avatar.height as f32;
        let max_sx = (avatar.width - 1) as i32;
        let max_sy = (avatar.height - 1) as i32;

        let x0 = rect.left.max(0);
        let y0 = rect.top.max(0);
        let x1 = rect.right.min(self.width);
        let y1 = rect.bottom.min(self.height);

        for y in y0..y1 {
            let py = y as f32 + 0.5;
            let v = ((y - rect.top) as f32 + 0.5) / dst_h as f32 * src_h - 0.5;
            let sy0 = v.floor() as i32;
            let fy = v - sy0 as f32;
            let sy0c = sy0.clamp(0, max_sy) as usize;
            let sy1c = (sy0 + 1).clamp(0, max_sy) as usize;

            for x in x0..x1 {
                let px = x as f32 + 0.5;
                let d = round_rect_sdf(px, py, cx, cy, hw, hh, r);
                let mask = clamp_f32(0.5 - d);
                if mask <= 0.0 {
                    continue;
                }
                let u = ((x - rect.left) as f32 + 0.5) / dst_w as f32 * src_w - 0.5;
                let sx0 = u.floor() as i32;
                let fx = u - sx0 as f32;
                let sx0c = sx0.clamp(0, max_sx) as usize;
                let sx1c = (sx0 + 1).clamp(0, max_sx) as usize;

                let sample = |sx: usize, sy: usize| -> [f32; 4] {
                    let i = (sy * avatar.width as usize + sx) * 4;
                    [
                        f32::from(avatar.rgba[i]),
                        f32::from(avatar.rgba[i + 1]),
                        f32::from(avatar.rgba[i + 2]),
                        f32::from(avatar.rgba[i + 3]) / 255.0,
                    ]
                };
                let p00 = sample(sx0c, sy0c);
                let p10 = sample(sx1c, sy0c);
                let p01 = sample(sx0c, sy1c);
                let p11 = sample(sx1c, sy1c);
                let lerp = |a: f32, b: f32, t: f32| a + (b - a) * t;
                let cr = lerp(lerp(p00[0], p10[0], fx), lerp(p01[0], p11[0], fx), fy);
                let cg = lerp(lerp(p00[1], p10[1], fx), lerp(p01[1], p11[1], fx), fy);
                let cb = lerp(lerp(p00[2], p10[2], fx), lerp(p01[2], p11[2], fx), fy);
                let ca = lerp(lerp(p00[3], p10[3], fx), lerp(p01[3], p11[3], fx), fy);
                let rgb = Rgb::new(
                    cr.round().clamp(0.0, 255.0) as u8,
                    cg.round().clamp(0.0, 255.0) as u8,
                    cb.round().clamp(0.0, 255.0) as u8,
                );
                self.blend(x, y, rgb, ca * mask);
            }
        }
    }

    fn draw_line(&mut self, from: (f32, f32), to: (f32, f32), stroke: StrokeStyle) {
        let (x0, y0) = from;
        let (x1, y1) = to;
        let pad = stroke.thickness * 0.5 + 1.5;
        let min_x = (x0.min(x1) - pad).floor() as i32;
        let min_y = (y0.min(y1) - pad).floor() as i32;
        let max_x = (x0.max(x1) + pad).ceil() as i32;
        let max_y = (y0.max(y1) + pad).ceil() as i32;
        let half_t = stroke.thickness * 0.5;
        for y in min_y.max(0)..max_y.min(self.height) {
            let py = y as f32 + 0.5;
            for x in min_x.max(0)..max_x.min(self.width) {
                let px = x as f32 + 0.5;
                let d = segment_distance(px, py, x0, y0, x1, y1) - half_t;
                let mask = clamp_f32(0.5 - d);
                if mask > 0.0 {
                    self.blend(x, y, stroke.rgb, stroke.alpha * mask);
                }
            }
        }
    }

    fn draw_text_aa(&mut self, scratch: &mut DibSurface, text: &str, style: TextDrawStyle) {
        let tw = style.dst.right - style.dst.left;
        let th = style.dst.bottom - style.dst.top;
        if tw <= 0 || th <= 0 || text.is_empty() {
            return;
        }
        let copy_w = tw.min(scratch.width);
        let copy_h = th.min(scratch.height);
        let stride = scratch.width as usize;
        let scratch_pixels = scratch.pixels_mut();
        for y in 0..copy_h as usize {
            let start = y * stride;
            scratch_pixels[start..start + copy_w as usize].fill(0);
        }
        let wtext = wide(text);
        let mut draw_rect = RECT {
            left: 0,
            top: 0,
            right: copy_w,
            bottom: copy_h,
        };
        unsafe {
            let old = SelectObject(scratch.dc, style.font);
            SetBkMode(scratch.dc, TRANSPARENT as i32);
            SetTextColor(scratch.dc, 0x00FF_FFFF);
            DrawTextW(
                scratch.dc,
                wtext.as_ptr(),
                -1,
                &mut draw_rect,
                style.flags | DT_NOPREFIX,
            );
            SelectObject(scratch.dc, old);
            GdiFlush();
        }
        let src = scratch.pixels();
        for y in 0..copy_h {
            let sy = y as usize * stride;
            let dy = style.dst.top + y;
            for x in 0..copy_w {
                let coverage = ((src[sy + x as usize] >> 8) & 0xFF) as f32 / 255.0;
                if coverage > 0.004 {
                    self.blend(style.dst.left + x, dy, style.rgb, coverage * style.alpha);
                }
            }
        }
    }
}

unsafe fn create_font(px: i32, weight: i32, family: &str) -> HFONT {
    let name = wide(family);
    unsafe {
        CreateFontW(
            -px.max(8),
            0,
            0,
            0,
            weight,
            0,
            0,
            0,
            1, // DEFAULT_CHARSET
            0,
            0,
            ANTIALIASED_QUALITY as u32,
            0,
            name.as_ptr(),
        )
    }
}

fn measure_text_size(
    scratch_dc: HDC,
    font: HFONT,
    text: &str,
    max_width: i32,
    multiline: bool,
) -> (i32, i32) {
    if text.is_empty() {
        return (0, 0);
    }
    let wtext = wide(text);
    let mut rect = RECT {
        left: 0,
        top: 0,
        right: max_width.max(1),
        bottom: 0,
    };
    let flags = if multiline {
        DT_CALCRECT | DT_LEFT | DT_TOP | DT_WORDBREAK | DT_NOPREFIX
    } else {
        DT_CALCRECT | DT_LEFT | DT_TOP | DT_SINGLELINE | DT_NOPREFIX
    };
    unsafe {
        let old = SelectObject(scratch_dc, font);
        DrawTextW(scratch_dc, wtext.as_ptr(), -1, &mut rect, flags);
        SelectObject(scratch_dc, old);
    }
    (
        (rect.right - rect.left).max(0),
        (rect.bottom - rect.top).max(0),
    )
}

fn avatar_tone(author_id: &str) -> Rgb {
    let sum: usize = author_id.encode_utf16().map(usize::from).sum();
    AVATAR_TONES[sum % AVATAR_TONES.len()]
}

fn first_initial(name: &str) -> String {
    name.chars()
        .next()
        .map(|ch| ch.to_uppercase().collect::<String>())
        .unwrap_or_else(|| "?".to_owned())
}

fn monitor_work_area(monitor: NotificationMonitor, shell_hwnd: isize) -> WorkArea {
    let handle = match monitor {
        NotificationMonitor::AppWindow
            if shell_hwnd != 0 && unsafe { IsWindow(shell_hwnd as HWND) } != 0 =>
        unsafe { MonitorFromWindow(shell_hwnd as HWND, MONITOR_DEFAULTTONEAREST) },
        _ => unsafe { MonitorFromPoint(POINT { x: 0, y: 0 }, MONITOR_DEFAULTTOPRIMARY) },
    };
    let mut info = MONITORINFO {
        cbSize: size_of::<MONITORINFO>() as u32,
        ..Default::default()
    };
    if unsafe { GetMonitorInfoW(handle, &mut info) } != 0 {
        WorkArea {
            left: info.rcWork.left,
            top: info.rcWork.top,
            right: info.rcWork.right,
            bottom: info.rcWork.bottom,
        }
    } else {
        WorkArea {
            left: 0,
            top: 0,
            right: 1920,
            bottom: 1080,
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum CardPhase {
    Entering,
    Visible,
    Exiting,
}

struct FontSet {
    author: HFONT,
    meta: HFONT,
    badge: HFONT,
    body: HFONT,
    avatar: HFONT,
}

impl FontSet {
    fn new(dpi: i32, family: &'static str, compact: bool) -> Self {
        Self {
            author: unsafe {
                create_font(scale_px(if compact { 13 } else { 14 }, dpi), 600, family)
            },
            meta: unsafe { create_font(scale_px(12, dpi), 400, family) },
            badge: unsafe { create_font(scale_px(11, dpi), 600, family) },
            body: unsafe { create_font(scale_px(13, dpi), 400, family) },
            avatar: unsafe {
                create_font(scale_px(if compact { 12 } else { 16 }, dpi), 600, family)
            },
        }
    }
}

impl Drop for FontSet {
    fn drop(&mut self) {
        unsafe {
            DeleteObject(self.author);
            DeleteObject(self.meta);
            DeleteObject(self.badge);
            DeleteObject(self.body);
            DeleteObject(self.avatar);
        }
    }
}

struct CardLayout {
    win_w: i32,
    win_h: i32,
    shadow_pad: i32,
    card: RECT,
    avatar: Option<RECT>,
    author_rect: RECT,
    channel_rect: RECT,
    badge_rect: Option<RECT>,
    badge_text_rect: Option<RECT>,
    close_rect: RECT,
    body_rect: RECT,
    accent_bar_rect: Option<RECT>,
    progress_rect: Option<RECT>,
}

struct CardWindowData {
    hwnd: HWND,
    channel_id: String,
    message_id: Option<String>,
    author_id: String,
    category: NotificationCategory,
    formatted: FormattedNotification,
    position: NotificationPosition,
    theme: ParsedTheme,
    avatar: Option<DecodedAvatar>,
    work_area: WorkArea,
    dpi: i32,
    duration_ms: f32,
    remaining_ms: f32,
    phase: CardPhase,
    phase_elapsed_ms: f32,
    hovered: bool,
    close_hovered: bool,
    tracking_mouse: bool,
    target_x: i32,
    target_y: i32,
    current_y: f32,
    fonts: FontSet,
    layout: CardLayout,
    surface: DibSurface,
    scratch: DibSurface,
    last_draw_x: i32,
    last_draw_y: i32,
    last_draw_alpha: u8,
    pending_action: Option<CardAction>,
}

enum CardAction {
    Close,
    OpenChannel {
        channel_id: String,
        message_id: Option<String>,
    },
}

fn compute_card_layout(
    scratch_dc: HDC,
    fonts: &FontSet,
    dpi: i32,
    theme: &ParsedTheme,
    formatted: &FormattedNotification,
) -> CardLayout {
    let compact = theme.layout == NotificationLayout::Compact;
    let shadow_pad = scale_px(8, dpi);
    let card_w = scale_px(theme.width_logical, dpi);
    let pad_x = scale_px(if compact { 12 } else { 14 }, dpi);
    let pad_y = scale_px(if compact { 9 } else { 12 }, dpi);
    let bar_w = if theme.accent_bar {
        scale_px(4, dpi).max(3)
    } else {
        0
    };
    let close_size = scale_px(22, dpi);
    let avatar_size = if theme.show_avatar {
        scale_px(if compact { 28 } else { 38 }, dpi)
    } else {
        0
    };
    let avatar_gap = if theme.show_avatar {
        scale_px(10, dpi)
    } else {
        0
    };

    let content_left = shadow_pad + bar_w + pad_x + avatar_size + avatar_gap;
    let close_left = shadow_pad + card_w - scale_px(8, dpi) - close_size;
    let close_top = shadow_pad + scale_px(if compact { 7 } else { 8 }, dpi);
    let close_rect = RECT {
        left: close_left,
        top: close_top,
        right: close_left + close_size,
        bottom: close_top + close_size,
    };
    let header_right = close_left - scale_px(6, dpi);
    let header_avail = (header_right - content_left).max(40);
    let header_h = scale_px(if compact { 18 } else { 20 }, dpi);
    let header_top = shadow_pad + pad_y;

    let badge_gap = scale_px(6, dpi);
    let badge_pad_x = scale_px(6, dpi);
    let (badge_rect, badge_text_rect, badge_reserved) = if let Some(badge) = formatted.badge {
        let (bw, bh) = measure_text_size(scratch_dc, fonts.badge, badge, header_avail / 2, false);
        let pill_w = (bw + badge_pad_x * 2).min(header_avail / 2);
        let pill_h = (bh + scale_px(3, dpi)).min(header_h);
        let pill_top = header_top + (header_h - pill_h) / 2;
        let pill_left = header_right - pill_w;
        (
            Some(RECT {
                left: pill_left,
                top: pill_top,
                right: pill_left + pill_w,
                bottom: pill_top + pill_h,
            }),
            Some(RECT {
                left: pill_left + badge_pad_x,
                top: pill_top + (pill_h - bh) / 2,
                right: pill_left + pill_w - badge_pad_x,
                bottom: pill_top + pill_h,
            }),
            pill_w + badge_gap,
        )
    } else {
        (None, None, 0)
    };

    let names_right = (header_right - badge_reserved).max(content_left + 24);
    let names_w = names_right - content_left;
    let channel_label = format!("#{}", formatted.channel_name);
    let (raw_author_w, author_h) = measure_text_size(
        scratch_dc,
        fonts.author,
        &formatted.author_name,
        names_w,
        false,
    );
    let (raw_channel_w, channel_h) =
        measure_text_size(scratch_dc, fonts.meta, &channel_label, names_w, false);
    let meta_gap = scale_px(6, dpi);

    let (author_w, channel_w) = if raw_author_w + meta_gap + raw_channel_w <= names_w {
        (raw_author_w, raw_channel_w)
    } else {
        let min_channel = raw_channel_w.min(names_w / 3);
        let max_author = (names_w - min_channel - meta_gap).max(24);
        let aw = raw_author_w.min(max_author);
        let cw = (names_w - aw - meta_gap).max(0);
        (aw, cw)
    };

    let author_rect = RECT {
        left: content_left,
        top: header_top + (header_h - author_h) / 2,
        right: content_left + author_w,
        bottom: header_top + header_h,
    };
    let channel_rect = RECT {
        left: author_rect.right + meta_gap,
        top: header_top + (header_h - channel_h) / 2,
        right: (author_rect.right + meta_gap + channel_w).min(names_right),
        bottom: header_top + header_h,
    };

    let body_top = header_top + header_h + scale_px(if compact { 2 } else { 4 }, dpi);
    let body_right = shadow_pad + card_w - pad_x;
    let body_w = (body_right - content_left).max(40);
    let (_, single_line_h) = measure_text_size(scratch_dc, fonts.body, "Аg", body_w, false);
    let max_body_h = if compact {
        single_line_h.max(scale_px(16, dpi))
    } else {
        (single_line_h * 3 + scale_px(2, dpi)).max(scale_px(20, dpi))
    };
    let measured_body_h = if compact {
        single_line_h.max(scale_px(16, dpi))
    } else {
        let (_, bh) = measure_text_size(scratch_dc, fonts.body, &formatted.body, body_w, true);
        bh.clamp(single_line_h.max(scale_px(16, dpi)), max_body_h)
    };
    let body_rect = RECT {
        left: content_left,
        top: body_top,
        right: body_right,
        bottom: body_top + measured_body_h,
    };

    let progress_h = if theme.show_progress {
        scale_px(3, dpi).max(2)
    } else {
        0
    };
    let content_bottom = body_rect
        .bottom
        .max(shadow_pad + pad_y + if theme.show_avatar { avatar_size } else { 0 });
    let card_h = (content_bottom - shadow_pad) + pad_y + progress_h;
    let card = RECT {
        left: shadow_pad,
        top: shadow_pad,
        right: shadow_pad + card_w,
        bottom: shadow_pad + card_h,
    };

    let avatar = theme.show_avatar.then(|| {
        let av_top = shadow_pad + (card_h - progress_h - avatar_size) / 2;
        RECT {
            left: shadow_pad + bar_w + pad_x,
            top: av_top,
            right: shadow_pad + bar_w + pad_x + avatar_size,
            bottom: av_top + avatar_size,
        }
    });
    let accent_bar_rect = theme.accent_bar.then_some(RECT {
        left: card.left,
        top: card.top,
        right: card.left + bar_w,
        bottom: card.bottom,
    });
    let progress_rect = theme.show_progress.then_some(RECT {
        left: card.left,
        top: card.bottom - progress_h,
        right: card.right,
        bottom: card.bottom,
    });

    CardLayout {
        win_w: card_w + shadow_pad * 2,
        win_h: card_h + shadow_pad * 2,
        shadow_pad,
        card,
        avatar,
        author_rect,
        channel_rect,
        badge_rect,
        badge_text_rect,
        close_rect,
        body_rect,
        accent_bar_rect,
        progress_rect,
    }
}

fn rect_contains(rect: RECT, x: i32, y: i32) -> bool {
    x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom
}

impl CardWindowData {
    fn render_content(&mut self) {
        let theme = self.theme;
        let layout = &self.layout;
        let radius = scale_px(theme.radius_card, self.dpi) as f32;
        let is_priority = self.category != NotificationCategory::Message;
        let highlight = is_priority && theme.highlight_mentions;
        let accent_color = match (self.category, highlight) {
            (NotificationCategory::Mention, true) => theme.accent,
            (NotificationCategory::Reply, true) => theme.warning,
            _ => theme.border,
        };
        let border_color = if highlight {
            accent_color.mix(theme.border, 0.58)
        } else if self.hovered {
            theme.border.mix(theme.text, 0.82)
        } else {
            theme.border
        };
        let border_alpha = if highlight { 0.92 } else { 0.86 };

        let surface_w = self.surface.width;
        let surface_h = self.surface.height;
        let mut canvas = AlphaCanvas::new(self.surface.pixels_mut(), surface_w, surface_h);
        canvas.clear();
        canvas.draw_shadow(
            layout.card,
            radius,
            layout.shadow_pad as f32,
            scale_px(2, self.dpi) as f32,
            if theme.dark { 0.38 } else { 0.16 },
        );
        canvas.draw_card_surface(
            layout.card,
            CardSurfaceStyle {
                radius,
                fill: theme.surface,
                fill_alpha: theme.opacity,
                border: border_color,
                border_alpha,
                border_width: scale_px(1, self.dpi).max(1) as f32,
            },
        );

        if let Some(bar_rect) = layout.accent_bar_rect {
            canvas.draw_card_clipped_rect(
                layout.card,
                radius,
                bar_rect,
                accent_color,
                if highlight { 0.96 } else { 0.85 },
            );
        }

        if let Some(av_rect) = layout.avatar {
            let av_w = (av_rect.right - av_rect.left) as f32;
            let av_radius = match theme.avatar_shape {
                NotificationAvatarShape::Circle => av_w * 0.5,
                NotificationAvatarShape::Rounded => (av_w * 0.28).max(4.0),
            };
            if let Some(avatar) = self.avatar.as_ref() {
                canvas.draw_avatar_image(av_rect, av_radius, avatar);
            } else {
                let tone = avatar_tone(&self.author_id);
                canvas.draw_round_rect(av_rect, av_radius, tone, 0.98);
                let initial = first_initial(&self.formatted.author_name);
                let (_, ih) = measure_text_size(
                    self.scratch.dc,
                    self.fonts.avatar,
                    &initial,
                    av_rect.right - av_rect.left,
                    false,
                );
                let (iw, _) = measure_text_size(
                    self.scratch.dc,
                    self.fonts.avatar,
                    &initial,
                    av_rect.right - av_rect.left,
                    false,
                );
                let ix = av_rect.left + (av_rect.right - av_rect.left - iw) / 2;
                let iy = av_rect.top + (av_rect.bottom - av_rect.top - ih) / 2;
                canvas.draw_text_aa(
                    &mut self.scratch,
                    &initial,
                    TextDrawStyle {
                        font: self.fonts.avatar,
                        dst: RECT {
                            left: ix,
                            top: iy,
                            right: av_rect.right,
                            bottom: av_rect.bottom,
                        },
                        rgb: Rgb::new(244, 247, 244),
                        flags: DT_LEFT | DT_TOP | DT_SINGLELINE,
                        alpha: 1.0,
                    },
                );
            }
        }

        // Author and channel header.
        canvas.draw_text_aa(
            &mut self.scratch,
            &self.formatted.author_name,
            TextDrawStyle {
                font: self.fonts.author,
                dst: layout.author_rect,
                rgb: theme.text,
                flags: DT_LEFT | DT_TOP | DT_SINGLELINE | DT_END_ELLIPSIS,
                alpha: 1.0,
            },
        );
        let channel_label = format!("#{}", self.formatted.channel_name);
        if layout.channel_rect.right > layout.channel_rect.left + 6 {
            canvas.draw_text_aa(
                &mut self.scratch,
                &channel_label,
                TextDrawStyle {
                    font: self.fonts.meta,
                    dst: layout.channel_rect,
                    rgb: theme.muted,
                    flags: DT_LEFT | DT_TOP | DT_SINGLELINE | DT_END_ELLIPSIS,
                    alpha: 0.95,
                },
            );
        }

        // Optional badge pill (Упоминание / Ответ).
        if let (Some(badge), Some(pill_rect), Some(text_rect)) = (
            self.formatted.badge,
            layout.badge_rect,
            layout.badge_text_rect,
        ) {
            let pill_fill = if highlight {
                accent_color
            } else {
                theme.raised
            };
            let pill_text = if highlight { theme.ink } else { theme.text };
            canvas.draw_round_rect(
                pill_rect,
                scale_px(theme.radius_badge, self.dpi) as f32,
                pill_fill,
                if highlight { 0.96 } else { 0.92 },
            );
            canvas.draw_text_aa(
                &mut self.scratch,
                badge,
                TextDrawStyle {
                    font: self.fonts.badge,
                    dst: text_rect,
                    rgb: pill_text,
                    flags: DT_LEFT | DT_TOP | DT_SINGLELINE,
                    alpha: 1.0,
                },
            );
        }

        // Close button (×).
        if self.close_hovered {
            canvas.draw_round_rect(
                layout.close_rect,
                scale_px(theme.radius_control.min(8), self.dpi) as f32,
                theme.raised,
                0.96,
            );
        }
        let cx = (layout.close_rect.left + layout.close_rect.right) as f32 * 0.5;
        let cy = (layout.close_rect.top + layout.close_rect.bottom) as f32 * 0.5;
        let arm = scale_px(4, self.dpi) as f32;
        let x_color = if self.close_hovered {
            theme.text
        } else {
            theme.muted
        };
        let stroke = StrokeStyle {
            thickness: (scale_px(1, self.dpi) as f32).max(1.3),
            rgb: x_color,
            alpha: 0.95,
        };
        canvas.draw_line((cx - arm, cy - arm), (cx + arm, cy + arm), stroke);
        canvas.draw_line((cx + arm, cy - arm), (cx - arm, cy + arm), stroke);

        // Message preview body.
        let body_flags = if theme.layout == NotificationLayout::Compact {
            DT_LEFT | DT_TOP | DT_SINGLELINE | DT_END_ELLIPSIS
        } else {
            DT_LEFT | DT_TOP | DT_WORDBREAK | DT_END_ELLIPSIS
        };
        canvas.draw_text_aa(
            &mut self.scratch,
            &self.formatted.body,
            TextDrawStyle {
                font: self.fonts.body,
                dst: layout.body_rect,
                rgb: theme.body,
                flags: body_flags,
                alpha: 0.98,
            },
        );

        // Progress bar.
        if let Some(progress_rect) = layout.progress_rect {
            let ratio = clamp_f32(self.remaining_ms / self.duration_ms.max(1.0));
            canvas.draw_card_clipped_rect(layout.card, radius, progress_rect, theme.border, 0.42);
            let bar_right = progress_rect.left
                + ((progress_rect.right - progress_rect.left) as f32 * ratio).round() as i32;
            if bar_right > progress_rect.left {
                let fill_color = if highlight {
                    accent_color
                } else {
                    theme.accent
                };
                canvas.draw_card_clipped_rect(
                    layout.card,
                    radius,
                    RECT {
                        left: progress_rect.left,
                        top: progress_rect.top,
                        right: bar_right,
                        bottom: progress_rect.bottom,
                    },
                    fill_color,
                    0.9,
                );
            }
        }
    }

    fn current_visual_pose(&self) -> (i32, i32, u8) {
        let anim = self.theme.effective_animation();
        let right_edge = matches!(
            self.position,
            NotificationPosition::BottomRight | NotificationPosition::TopRight
        );
        let slide_distance = scale_px(36, self.dpi) as f32;
        let (dx, alpha_f) = match (anim, self.phase) {
            (NotificationAnimation::None, CardPhase::Exiting) => (0.0, 0.0),
            (NotificationAnimation::None, _) => (0.0, 1.0),
            (NotificationAnimation::Fade, CardPhase::Entering) => (
                0.0,
                ease_out_cubic(self.phase_elapsed_ms / ENTER_DURATION_MS),
            ),
            (NotificationAnimation::Fade, CardPhase::Visible) => (0.0, 1.0),
            (NotificationAnimation::Fade, CardPhase::Exiting) => (
                0.0,
                1.0 - ease_out_cubic(self.phase_elapsed_ms / EXIT_DURATION_MS),
            ),
            (NotificationAnimation::Slide, CardPhase::Entering) => {
                let p = ease_out_cubic(self.phase_elapsed_ms / ENTER_DURATION_MS);
                let offset = (1.0 - p) * slide_distance;
                (if right_edge { offset } else { -offset }, p)
            }
            (NotificationAnimation::Slide, CardPhase::Visible) => (0.0, 1.0),
            (NotificationAnimation::Slide, CardPhase::Exiting) => {
                let p = ease_out_cubic(self.phase_elapsed_ms / EXIT_DURATION_MS);
                let offset = p * slide_distance;
                (if right_edge { offset } else { -offset }, 1.0 - p)
            }
        };
        let x = self.target_x + dx.round() as i32;
        let y = self.current_y.round() as i32;
        let alpha = (clamp_f32(alpha_f) * 255.0).round() as u8;
        (x, y, alpha)
    }

    fn push_layered(&mut self, force: bool) {
        if self.hwnd.is_null() {
            return;
        }
        let (x, y, alpha) = self.current_visual_pose();
        if !force && x == self.last_draw_x && y == self.last_draw_y && alpha == self.last_draw_alpha
        {
            return;
        }
        self.last_draw_x = x;
        self.last_draw_y = y;
        self.last_draw_alpha = alpha;
        let pt_dst = POINT { x, y };
        let size = SIZE {
            cx: self.surface.width,
            cy: self.surface.height,
        };
        let pt_src = POINT { x: 0, y: 0 };
        let blend = BLENDFUNCTION {
            BlendOp: AC_SRC_OVER as u8,
            BlendFlags: 0,
            SourceConstantAlpha: alpha,
            AlphaFormat: AC_SRC_ALPHA as u8,
        };
        unsafe {
            UpdateLayeredWindow(
                self.hwnd,
                null_mut(),
                &pt_dst,
                &size,
                self.surface.dc,
                &pt_src,
                0,
                &blend,
                ULW_ALPHA,
            );
        }
    }

    fn start_exit(&mut self) {
        if self.phase == CardPhase::Exiting {
            return;
        }
        self.phase = CardPhase::Exiting;
        self.phase_elapsed_ms = 0.0;
    }

    fn is_finished(&self) -> bool {
        if self.phase != CardPhase::Exiting {
            return false;
        }
        self.theme.effective_animation() == NotificationAnimation::None
            || self.phase_elapsed_ms >= EXIT_DURATION_MS
    }
}

struct HostState {
    app: AppHandle,
    queue: Arc<Mutex<VecDeque<HostCommand>>>,
    host_hwnd: HWND,
    font_resource: HANDLE,
    golos_loaded: bool,
    cards: Vec<Rc<RefCell<CardWindowData>>>,
    timer_running: bool,
    last_tick: Instant,
}

impl HostState {
    fn drain_commands(&mut self) -> bool {
        let pending: Vec<HostCommand> = {
            let mut guard = self.queue.lock().unwrap_or_else(|err| err.into_inner());
            guard.drain(..).collect()
        };
        let mut should_quit = false;
        for command in pending {
            match command {
                HostCommand::Show(request) => self.add_card(*request),
                HostCommand::DismissAll => self.dismiss_all(),
                HostCommand::Shutdown => {
                    self.dismiss_all();
                    should_quit = true;
                }
            }
        }
        should_quit
    }

    fn add_card(&mut self, request: ShowRequest) {
        let theme = ParsedTheme::from_dto(&request.theme);
        let work_area = monitor_work_area(request.monitor, request.shell_hwnd);
        let instance = unsafe { GetModuleHandleW(null_mut()) };
        let class = wide(CARD_CLASS);

        // Create hidden popup window at target monitor first to read its exact DPI.
        let hwnd = unsafe {
            CreateWindowExW(
                WS_EX_LAYERED | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
                class.as_ptr(),
                wide("xeoncraft").as_ptr(),
                WS_POPUP,
                work_area.left,
                work_area.top,
                10,
                10,
                null_mut(),
                null_mut(),
                instance,
                null_mut(),
            )
        };
        if hwnd.is_null() {
            return;
        }
        let dpi = unsafe { GetDpiForWindow(hwnd) }.max(96) as i32;
        let family = theme.font_name(self.golos_loaded);
        let fonts = FontSet::new(dpi, family, theme.layout == NotificationLayout::Compact);
        let Some(scratch_measure) =
            (unsafe { DibSurface::new(scale_px(theme.width_logical, dpi), scale_px(120, dpi)) })
        else {
            unsafe { DestroyWindow(hwnd) };
            return;
        };
        let layout =
            compute_card_layout(scratch_measure.dc, &fonts, dpi, &theme, &request.formatted);
        drop(scratch_measure);

        let win_w = layout.win_w;
        let win_h = layout.win_h;
        let Some(surface) = (unsafe { DibSurface::new(win_w, win_h) }) else {
            unsafe { DestroyWindow(hwnd) };
            return;
        };
        let Some(scratch) = (unsafe { DibSurface::new(win_w, win_h) }) else {
            unsafe { DestroyWindow(hwnd) };
            return;
        };

        let anim = theme.effective_animation();
        let data = Rc::new(RefCell::new(CardWindowData {
            hwnd,
            channel_id: request.channel_id,
            message_id: request.message_id,
            author_id: request.author_id,
            category: request.category,
            formatted: request.formatted,
            position: request.position,
            theme,
            avatar: request.avatar,
            work_area,
            dpi,
            duration_ms: request.duration_ms as f32,
            remaining_ms: request.duration_ms as f32,
            phase: if anim == NotificationAnimation::None {
                CardPhase::Visible
            } else {
                CardPhase::Entering
            },
            phase_elapsed_ms: 0.0,
            hovered: false,
            close_hovered: false,
            tracking_mouse: false,
            target_x: work_area.left,
            target_y: work_area.top,
            current_y: work_area.top as f32,
            fonts,
            layout,
            surface,
            scratch,
            last_draw_x: i32::MIN,
            last_draw_y: i32::MIN,
            last_draw_alpha: 0,
            pending_action: None,
        }));

        let ptr = Rc::into_raw(Rc::clone(&data));
        unsafe { SetWindowLongPtrW(hwnd, GWLP_USERDATA, ptr as isize) };

        // Insert newest at index 0 so it sits at the anchor corner and pushes older cards outward.
        self.cards.insert(0, data);

        // Evict oldest active cards on the same stack if over max_visible.
        let active_indices: Vec<usize> = self
            .cards
            .iter()
            .enumerate()
            .filter_map(|(idx, c)| (c.borrow().phase != CardPhase::Exiting).then_some(idx))
            .collect();
        let to_evict = eviction_count(active_indices.len(), request.max_visible);
        if to_evict > 0 {
            for &idx in active_indices.iter().rev().take(to_evict) {
                self.cards[idx].borrow_mut().start_exit();
            }
        }

        self.relayout(true);
        {
            let mut card = self.cards[0].borrow_mut();
            card.render_content();
            card.push_layered(true);
        }
        unsafe {
            ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        }
        self.sync_timer();
    }

    fn relayout(&mut self, snap_newest: bool) {
        // Group cards by (position, monitor work area) so stacks never collide.
        let mut groups: Vec<(NotificationPosition, WorkArea, Vec<usize>)> = Vec::new();
        for (idx, card_rc) in self.cards.iter().enumerate() {
            let card = card_rc.borrow();
            if let Some(group) = groups
                .iter_mut()
                .find(|(pos, wa, _)| *pos == card.position && *wa == card.work_area)
            {
                group.2.push(idx);
            } else {
                groups.push((card.position, card.work_area, vec![idx]));
            }
        }

        for (position, work, indices) in groups {
            let first_dpi = self.cards[indices[0]].borrow().dpi;
            let edge_margin = scale_px(16, first_dpi);
            let gap = scale_px(10, first_dpi);
            let sizes: Vec<(i32, i32)> = indices
                .iter()
                .map(|&idx| {
                    let c = self.cards[idx].borrow();
                    (
                        c.layout.card.right - c.layout.card.left,
                        c.layout.card.bottom - c.layout.card.top,
                    )
                })
                .collect();
            let rects: Vec<CardRect> =
                compute_stack_rects(work, position, &sizes, edge_margin, gap);
            for (pos_in_group, (&card_idx, rect)) in indices.iter().zip(rects.iter()).enumerate() {
                let mut card = self.cards[card_idx].borrow_mut();
                let shadow_pad = card.layout.shadow_pad;
                card.target_x = rect.x - shadow_pad;
                card.target_y = rect.y - shadow_pad;
                let instant = card.theme.effective_animation() == NotificationAnimation::None;
                if instant || (snap_newest && pos_in_group == 0) {
                    card.current_y = card.target_y as f32;
                }
            }
        }
    }

    fn tick(&mut self) {
        let now = Instant::now();
        let dt_ms = (now.duration_since(self.last_tick).as_secs_f32() * 1000.0).clamp(1.0, 100.0);
        self.last_tick = now;

        let mut actions: Vec<CardAction> = Vec::new();
        let mut destroyed: Vec<HWND> = Vec::new();
        let mut need_relayout = false;

        let mut i = 0;
        while i < self.cards.len() {
            let (finished, action) = {
                let mut card = self.cards[i].borrow_mut();
                if let Some(action) = card.pending_action.take() {
                    actions.push(action);
                    card.start_exit();
                }

                let prev_ratio_bucket =
                    ((card.remaining_ms / card.duration_ms.max(1.0)) * 500.0).round() as i32;

                match card.phase {
                    CardPhase::Entering => {
                        card.phase_elapsed_ms += dt_ms;
                        if card.phase_elapsed_ms >= ENTER_DURATION_MS {
                            card.phase = CardPhase::Visible;
                            card.phase_elapsed_ms = 0.0;
                        }
                    }
                    CardPhase::Visible => {
                        if !card.hovered {
                            card.remaining_ms = (card.remaining_ms - dt_ms).max(0.0);
                            if card.remaining_ms <= 0.0 {
                                card.start_exit();
                            }
                        }
                    }
                    CardPhase::Exiting => {
                        card.phase_elapsed_ms += dt_ms;
                    }
                }

                // Smooth vertical slot shifting.
                let dy = card.target_y as f32 - card.current_y;
                if dy.abs() < 0.5 || card.theme.effective_animation() == NotificationAnimation::None
                {
                    card.current_y = card.target_y as f32;
                } else {
                    let step = 1.0 - (-dt_ms / 55.0).exp();
                    card.current_y += dy * step;
                }

                let next_ratio_bucket =
                    ((card.remaining_ms / card.duration_ms.max(1.0)) * 500.0).round() as i32;
                let dirty_progress =
                    card.theme.show_progress && next_ratio_bucket != prev_ratio_bucket;
                if dirty_progress {
                    card.render_content();
                }
                card.push_layered(dirty_progress);
                (card.is_finished(), card.hwnd)
            };

            if finished {
                self.cards.remove(i);
                destroyed.push(action);
                need_relayout = true;
            } else {
                i += 1;
            }
        }

        for hwnd in destroyed {
            unsafe { DestroyWindow(hwnd) };
        }
        if need_relayout && !self.cards.is_empty() {
            self.relayout(false);
        }

        for action in actions {
            if let CardAction::OpenChannel {
                channel_id,
                message_id,
            } = action
            {
                crate::background::show_window(&self.app);
                let _ = self.app.emit_to(
                    EventTarget::webview(crate::desktop::MAIN),
                    OPEN_NOTIFICATION_CHANNEL_EVENT,
                    NotificationChannelTarget {
                        channel_id,
                        message_id,
                    },
                );
            }
        }

        self.sync_timer();
    }

    fn dismiss_all(&mut self) {
        let hwnds: Vec<HWND> = self
            .cards
            .drain(..)
            .map(|card| card.borrow().hwnd)
            .collect();
        for hwnd in hwnds {
            unsafe { DestroyWindow(hwnd) };
        }
        self.sync_timer();
    }

    fn sync_timer(&mut self) {
        if !self.cards.is_empty() && !self.timer_running {
            self.last_tick = Instant::now();
            unsafe { SetTimer(self.host_hwnd, TIMER_TICK, TICK_INTERVAL_MS, None) };
            self.timer_running = true;
        } else if self.cards.is_empty() && self.timer_running {
            unsafe { KillTimer(self.host_hwnd, TIMER_TICK) };
            self.timer_running = false;
        }
    }
}

fn run_ui_thread(
    app: AppHandle,
    queue: Arc<Mutex<VecDeque<HostCommand>>>,
    hwnd_out: Arc<AtomicIsize>,
    ready_tx: mpsc::SyncSender<Result<(), ()>>,
) {
    let instance = unsafe { GetModuleHandleW(null_mut()) };
    let host_class = wide(HOST_CLASS);
    let card_class = wide(CARD_CLASS);

    static HOST_REG: OnceLock<bool> = OnceLock::new();
    let host_ok = *HOST_REG.get_or_init(|| unsafe {
        RegisterClassW(&WNDCLASSW {
            lpfnWndProc: Some(host_wnd_proc),
            hInstance: instance,
            lpszClassName: host_class.as_ptr(),
            ..Default::default()
        }) != 0
    });

    static CARD_REG: OnceLock<bool> = OnceLock::new();
    let card_ok = *CARD_REG.get_or_init(|| unsafe {
        RegisterClassW(&WNDCLASSW {
            lpfnWndProc: Some(card_wnd_proc),
            hInstance: instance,
            lpszClassName: card_class.as_ptr(),
            hCursor: LoadCursorW(null_mut(), IDC_HAND),
            ..Default::default()
        }) != 0
    });

    if !host_ok || !card_ok {
        let _ = ready_tx.send(Err(()));
        return;
    }

    let host_hwnd = unsafe {
        CreateWindowExW(
            0,
            host_class.as_ptr(),
            wide("XeoncraftNotificationHost").as_ptr(),
            0,
            0,
            0,
            0,
            0,
            HWND_MESSAGE,
            null_mut(),
            instance,
            null_mut(),
        )
    };
    if host_hwnd.is_null() {
        let _ = ready_tx.send(Err(()));
        return;
    }

    let font_data = include_bytes!("../../../ui/src/assets/golos-text.ttf");
    let mut font_count = 0u32;
    let font_resource = unsafe {
        AddFontMemResourceEx(
            font_data.as_ptr().cast(),
            font_data.len() as u32,
            std::ptr::null(),
            &raw mut font_count,
        )
    };
    let golos_loaded = !font_resource.is_null();

    let state = Box::new(HostState {
        app,
        queue,
        host_hwnd,
        font_resource,
        golos_loaded,
        cards: Vec::new(),
        timer_running: false,
        last_tick: Instant::now(),
    });
    unsafe { SetWindowLongPtrW(host_hwnd, GWLP_USERDATA, Box::into_raw(state) as isize) };

    hwnd_out.store(host_hwnd as isize, Ordering::Release);
    let _ = ready_tx.send(Ok(()));

    let mut msg = MSG::default();
    while unsafe { GetMessageW(&mut msg, null_mut(), 0, 0) } > 0 {
        unsafe {
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }

    hwnd_out.store(0, Ordering::Release);
    let raw = unsafe { GetWindowLongPtrW(host_hwnd, GWLP_USERDATA) as *mut HostState };
    if !raw.is_null() {
        let mut state = unsafe { Box::from_raw(raw) };
        unsafe { SetWindowLongPtrW(host_hwnd, GWLP_USERDATA, 0) };
        state.dismiss_all();
        if !state.font_resource.is_null() {
            unsafe { RemoveFontMemResourceEx(state.font_resource) };
        }
    }
    unsafe { DestroyWindow(host_hwnd) };
}

unsafe extern "system" fn host_wnd_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    match msg {
        WM_APP_WAKE => {
            let ptr = unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut HostState };
            if let Some(state) = unsafe { ptr.as_mut() }
                && state.drain_commands()
            {
                unsafe { PostQuitMessage(0) };
            }
            0
        }
        WM_TIMER => {
            if wparam == TIMER_TICK {
                let ptr = unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut HostState };
                if let Some(state) = unsafe { ptr.as_mut() } {
                    state.tick();
                }
            }
            0
        }
        _ => unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) },
    }
}

fn mouse_pos(lparam: LPARAM) -> (i32, i32) {
    ((lparam as i16) as i32, ((lparam >> 16) as i16) as i32)
}

unsafe extern "system" fn card_wnd_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    if msg == WM_NCCREATE {
        let create = unsafe { &*(lparam as *const CREATESTRUCTW) };
        if !create.lpCreateParams.is_null() {
            unsafe { SetWindowLongPtrW(hwnd, GWLP_USERDATA, create.lpCreateParams as isize) };
        }
        return unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) };
    }
    if msg == WM_MOUSEACTIVATE {
        return MA_NOACTIVATE as LRESULT;
    }
    if msg == WM_NCDESTROY {
        let ptr =
            unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *const RefCell<CardWindowData> };
        if !ptr.is_null() {
            unsafe {
                SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0);
                drop(Rc::from_raw(ptr));
            }
        }
        return unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) };
    }

    let ptr = unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *const RefCell<CardWindowData> };
    let Some(cell) = (unsafe { ptr.as_ref() }) else {
        return unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) };
    };

    match msg {
        WM_SETCURSOR => {
            if (lparam as u16) as u32 == HTCLIENT {
                unsafe { SetCursor(LoadCursorW(null_mut(), IDC_HAND)) };
                return 1;
            }
            unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) }
        }
        WM_MOUSEMOVE => {
            let (x, y) = mouse_pos(lparam);
            if let Ok(mut card) = cell.try_borrow_mut() {
                if !card.tracking_mouse {
                    let mut tme = TRACKMOUSEEVENT {
                        cbSize: size_of::<TRACKMOUSEEVENT>() as u32,
                        dwFlags: TME_LEAVE,
                        hwndTrack: hwnd,
                        dwHoverTime: 0,
                    };
                    if unsafe { TrackMouseEvent(&mut tme) } != 0 {
                        card.tracking_mouse = true;
                    }
                }
                let prev_hover = card.hovered;
                let prev_close = card.close_hovered;
                card.hovered = true;
                card.close_hovered = rect_contains(card.layout.close_rect, x, y);
                if prev_hover != card.hovered || prev_close != card.close_hovered {
                    card.render_content();
                    card.push_layered(true);
                }
            }
            0
        }
        WM_MOUSELEAVE => {
            if let Ok(mut card) = cell.try_borrow_mut() {
                card.tracking_mouse = false;
                if card.hovered || card.close_hovered {
                    card.hovered = false;
                    card.close_hovered = false;
                    card.render_content();
                    card.push_layered(true);
                }
            }
            0
        }
        WM_RBUTTONUP => {
            if let Ok(mut card) = cell.try_borrow_mut() {
                card.pending_action = Some(CardAction::Close);
                card.start_exit();
            }
            0
        }
        WM_LBUTTONUP => {
            let (x, y) = mouse_pos(lparam);
            if let Ok(mut card) = cell.try_borrow_mut() {
                if rect_contains(card.layout.close_rect, x, y) {
                    card.pending_action = Some(CardAction::Close);
                } else {
                    card.pending_action = Some(CardAction::OpenChannel {
                        channel_id: card.channel_id.clone(),
                        message_id: card.message_id.clone(),
                    });
                }
                card.start_exit();
            }
            0
        }
        _ => unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) },
    }
}
