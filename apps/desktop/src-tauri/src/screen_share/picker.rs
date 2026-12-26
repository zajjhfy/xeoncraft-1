use super::{CAPTURE_ERROR, Selection, Source};
use std::{cell::Cell, mem::size_of, ptr::null_mut, sync::OnceLock};
use tokio::sync::watch;
use windows_capture::{monitor::Monitor, window::Window};
use windows_sys::Win32::{
    Foundation::{HANDLE, HWND, LPARAM, LRESULT, RECT, WPARAM},
    Graphics::{Dwm::*, Gdi::*},
    System::LibraryLoader::GetModuleHandleW,
    UI::{
        Controls::{DRAWITEMSTRUCT, ODS_DISABLED, ODS_FOCUS, ODS_SELECTED},
        HiDpi::{AdjustWindowRectExForDpi, GetDpiForWindow},
        Input::KeyboardAndMouse::{EnableWindow, IsWindowEnabled, SetFocus, VK_ESCAPE, VK_RETURN},
        WindowsAndMessaging::*,
    },
};

const BG: u32 = rgb(20, 25, 22);
const SURFACE: u32 = rgb(27, 36, 30);
const SELECTED: u32 = rgb(40, 55, 33);
const EDGE: u32 = rgb(43, 53, 45);
const TEXT: u32 = rgb(242, 245, 239);
const MUTED: u32 = rgb(165, 176, 165);
const ACCENT: u32 = rgb(208, 247, 137);
const WINDOWS: u16 = 101;
const MONITORS: u16 = 102;
const SOURCES: u16 = 103;
const START: u16 = 104;
const CANCEL: u16 = 105;
const SOUND: u16 = 106;

const fn rgb(r: u32, g: u32, b: u32) -> u32 {
    r | (g << 8) | (b << 16)
}

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain([0]).collect()
}

struct Entry {
    source: Source,
    name: String,
    bitmap: HBITMAP,
}

impl Drop for Entry {
    fn drop(&mut self) {
        if !self.bitmap.is_null() {
            unsafe { DeleteObject(self.bitmap) };
        }
    }
}

struct Dialog {
    tabs: [Vec<Entry>; 2],
    current: Cell<usize>,
    list: Cell<HWND>,
    start: Cell<HWND>,
    font: HFONT,
    heading_font: HFONT,
    font_resource: HANDLE,
    surface: HBRUSH,
    bg: HBRUSH,
    thumbnail: Cell<isize>,
    result: Cell<Option<Selection>>,
    closing: Cell<bool>,
    sound: Cell<bool>,
    dpi: i32,
}

impl Dialog {
    fn px(&self, n: i32) -> i32 {
        (n * self.dpi + 48) / 96
    }

    fn rect(&self, left: i32, top: i32, right: i32, bottom: i32) -> RECT {
        RECT {
            left: self.px(left),
            top: self.px(top),
            right: self.px(right),
            bottom: self.px(bottom),
        }
    }

    unsafe fn control(
        &self,
        parent: HWND,
        class: &str,
        title: &str,
        id: u16,
        area: RECT,
        style: u32,
    ) -> HWND {
        unsafe {
            let control = CreateWindowExW(
                0,
                wide(class).as_ptr(),
                wide(title).as_ptr(),
                WS_CHILD | WS_VISIBLE | WS_TABSTOP | style,
                area.left,
                area.top,
                area.right - area.left,
                area.bottom - area.top,
                parent,
                id as usize as _,
                GetModuleHandleW(std::ptr::null()),
                std::ptr::null(),
            );
            SendMessageW(control, WM_SETFONT, self.font as _, 1);
            control
        }
    }

    unsafe fn reload(&self, hwnd: HWND, tab: usize) {
        self.current.set(tab);
        unsafe {
            SendMessageW(self.list.get(), LB_RESETCONTENT, 0, 0);
            for entry in &self.tabs[tab] {
                SendMessageW(
                    self.list.get(),
                    LB_ADDSTRING,
                    0,
                    wide(&entry.name).as_ptr() as _,
                );
            }
            if !self.tabs[tab].is_empty() {
                SendMessageW(self.list.get(), LB_SETCURSEL, 0, 0);
            }
            self.refresh(hwnd);
            RedrawWindow(
                hwnd,
                std::ptr::null(),
                null_mut(),
                RDW_INVALIDATE | RDW_ALLCHILDREN,
            );
        }
    }

    fn selected(&self) -> Option<&Entry> {
        let row = unsafe { SendMessageW(self.list.get(), LB_GETCURSEL, 0, 0) };
        self.tabs[self.current.get()].get(row as usize)
    }

    unsafe fn refresh(&self, hwnd: HWND) {
        unsafe {
            let previous = self.thumbnail.replace(0);
            if previous != 0 {
                DwmUnregisterThumbnail(previous);
            }
            EnableWindow(self.start.get(), self.selected().is_some() as i32);
            if let Some(Entry {
                source: Source::Window { window, .. },
                ..
            }) = self.selected()
            {
                let mut thumbnail = 0;
                if DwmRegisterThumbnail(hwnd, window.as_raw_hwnd(), &mut thumbnail) >= 0 {
                    let mut size = Default::default();
                    DwmQueryThumbnailSourceSize(thumbnail, &mut size);
                    let area = self.rect(350, 115, 705, 307);
                    let properties = DWM_THUMBNAIL_PROPERTIES {
                        dwFlags: DWM_TNP_RECTDESTINATION | DWM_TNP_VISIBLE,
                        rcDestination: fit(area, size.cx, size.cy),
                        fVisible: 1,
                        ..Default::default()
                    };
                    if DwmUpdateThumbnailProperties(thumbnail, &properties) >= 0 {
                        self.thumbnail.set(thumbnail);
                    } else {
                        DwmUnregisterThumbnail(thumbnail);
                    }
                }
            }
            InvalidateRect(hwnd, std::ptr::null(), 0);
        }
    }
}

impl Drop for Dialog {
    fn drop(&mut self) {
        unsafe {
            DeleteObject(self.font);
            DeleteObject(self.heading_font);
            DeleteObject(self.surface);
            DeleteObject(self.bg);
            if !self.font_resource.is_null() {
                RemoveFontMemResourceEx(self.font_resource);
            }
        }
    }
}

fn fit(area: RECT, width: i32, height: i32) -> RECT {
    let (width, height) = (width.max(1), height.max(1));
    let scale = (f64::from(area.right - area.left) / f64::from(width))
        .min(f64::from(area.bottom - area.top) / f64::from(height));
    let (w, h) = (
        (f64::from(width) * scale) as i32,
        (f64::from(height) * scale) as i32,
    );
    let (x, y) = (
        (area.left + area.right - w) / 2,
        (area.top + area.bottom - h) / 2,
    );
    RECT {
        left: x,
        top: y,
        right: x + w,
        bottom: y + h,
    }
}

pub(super) fn pick(
    owner: usize,
    cancel: watch::Receiver<bool>,
) -> Result<Option<Selection>, &'static str> {
    let owner = owner as HWND;
    let windows = Window::enumerate()
        .map_err(|_| CAPTURE_ERROR)?
        .into_iter()
        .filter_map(|window| {
            let name = window.title().ok()?;
            (!name.trim().is_empty()).then_some(Entry {
                source: Source::Window {
                    window,
                    pid: window.process_id().ok()?,
                },
                name,
                bitmap: null_mut(),
            })
        })
        .collect();
    let monitors = Monitor::enumerate()
        .map_err(|_| CAPTURE_ERROR)?
        .into_iter()
        .enumerate()
        .map(|(index, monitor)| Entry {
            source: Source::Monitor(monitor),
            name: format!(
                "Экран {} · {} × {}",
                index + 1,
                monitor.width().unwrap_or_default(),
                monitor.height().unwrap_or_default()
            ),
            bitmap: unsafe { monitor_preview(monitor) },
        })
        .collect();
    unsafe {
        let class = wide("XeoncraftScreenSharePicker");
        let instance = GetModuleHandleW(std::ptr::null());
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
        let font_data = include_bytes!("../../../ui/src/assets/golos-text.ttf");
        let mut font_count = 0;
        let font_resource = AddFontMemResourceEx(
            font_data.as_ptr().cast(),
            font_data.len() as u32,
            std::ptr::null(),
            &raw mut font_count,
        );
        let family = if font_resource.is_null() {
            "Segoe UI"
        } else {
            "Golos Text"
        };
        let mut dialog = Dialog {
            tabs: [windows, monitors],
            current: Cell::new(0),
            list: Cell::new(null_mut()),
            start: Cell::new(null_mut()),
            font: null_mut(),
            heading_font: null_mut(),
            font_resource,
            thumbnail: Cell::new(0),
            result: Cell::new(None),
            closing: Cell::new(false),
            sound: Cell::new(false),
            bg: CreateSolidBrush(BG),
            surface: CreateSolidBrush(SURFACE),
            dpi: GetDpiForWindow(owner).max(96) as i32,
        };
        dialog.font = font(dialog.px(15), 400, family);
        dialog.heading_font = font(dialog.px(23), 600, family);
        let style = WS_CAPTION | WS_SYSMENU;
        let mut rect = dialog.rect(0, 0, 726, 396);
        AdjustWindowRectExForDpi(
            &mut rect,
            style,
            0,
            WS_EX_DLGMODALFRAME | WS_EX_CONTROLPARENT,
            dialog.dpi as _,
        );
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
            WS_EX_DLGMODALFRAME | WS_EX_CONTROLPARENT,
            class.as_ptr(),
            wide("Xeoncraft").as_ptr(),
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
        let dark: i32 = 1;
        DwmSetWindowAttribute(
            hwnd,
            DWMWA_USE_IMMERSIVE_DARK_MODE as _,
            (&raw const dark).cast(),
            size_of::<i32>() as _,
        );
        // Keep the dialog itself out of a monitor stream where Windows supports it.
        SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE);
        let restore_owner = IsWindowEnabled(owner) != 0;
        if restore_owner {
            EnableWindow(owner, 0);
        }
        SetTimer(hwnd, 1, 100, None);
        ShowWindow(hwnd, SW_SHOW);
        SetForegroundWindow(hwnd);
        SetFocus(dialog.list.get());
        let mut msg = MSG::default();
        while IsWindow(hwnd) != 0
            && !dialog.closing.get()
            && !*cancel.borrow()
            && GetMessageW(&mut msg, null_mut(), 0, 0) > 0
        {
            if msg.message == WM_KEYDOWN && msg.wParam == VK_ESCAPE as usize {
                break;
            }
            if msg.message == WM_KEYDOWN
                && msg.wParam == VK_RETURN as usize
                && msg.hwnd == dialog.list.get()
            {
                SendMessageW(hwnd, WM_COMMAND, START.into(), 0);
                continue;
            }
            if IsDialogMessageW(hwnd, &msg) == 0 {
                TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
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
        Ok(dialog.result.get().filter(|_| !*cancel.borrow()))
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

unsafe fn monitor_preview(monitor: Monitor) -> HBITMAP {
    unsafe {
        let mut info = MONITORINFO {
            cbSize: size_of::<MONITORINFO>() as _,
            ..Default::default()
        };
        if GetMonitorInfoW(monitor.as_raw_hmonitor(), &mut info) == 0 {
            return null_mut();
        }
        let rect = info.rcMonitor;
        let dc = GetDC(null_mut());
        let memory = CreateCompatibleDC(dc);
        let bitmap = CreateCompatibleBitmap(dc, 480, 270);
        let old = SelectObject(memory, bitmap);
        SetStretchBltMode(memory, HALFTONE);
        let ok = StretchBlt(
            memory,
            0,
            0,
            480,
            270,
            dc,
            rect.left,
            rect.top,
            rect.right - rect.left,
            rect.bottom - rect.top,
            SRCCOPY,
        );
        SelectObject(memory, old);
        DeleteDC(memory);
        ReleaseDC(null_mut(), dc);
        if ok == 0 {
            DeleteObject(bitmap);
            return null_mut();
        }
        bitmap
    }
}

unsafe fn fill(dc: HDC, area: &RECT, color: u32) {
    unsafe {
        let brush = CreateSolidBrush(color);
        FillRect(dc, area, brush);
        DeleteObject(brush);
    }
}

unsafe fn label(dc: HDC, text: &str, mut rect: RECT, color: u32, flags: u32) {
    unsafe {
        SetBkMode(dc, TRANSPARENT as _);
        SetTextColor(dc, color);
        DrawTextW(
            dc,
            wide(text).as_ptr(),
            -1,
            &mut rect,
            flags | DT_SINGLELINE | DT_VCENTER | DT_END_ELLIPSIS | DT_NOPREFIX,
        );
    }
}

unsafe extern "system" fn window_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    unsafe {
        if msg == WM_NCCREATE {
            let create = &*(lparam as *const CREATESTRUCTW);
            SetWindowLongPtrW(hwnd, GWLP_USERDATA, create.lpCreateParams as isize);
        }
        let Some(dialog) = (GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *const Dialog).as_ref()
        else {
            return DefWindowProcW(hwnd, msg, wparam, lparam);
        };
        // USER32 can re-enter while changing controls. Dialog mutation uses Cell.
        match msg {
            WM_CREATE => {
                dialog.control(
                    hwnd,
                    "BUTTON",
                    "Окна",
                    WINDOWS,
                    dialog.rect(20, 65, 110, 97),
                    BS_OWNERDRAW as _,
                );
                dialog.control(
                    hwnd,
                    "BUTTON",
                    "Экраны",
                    MONITORS,
                    dialog.rect(118, 65, 218, 97),
                    BS_OWNERDRAW as _,
                );
                dialog.list.set(dialog.control(
                    hwnd,
                    "LISTBOX",
                    "",
                    SOURCES,
                    dialog.rect(20, 115, 332, 332),
                    WS_VSCROLL
                        | (LBS_NOTIFY | LBS_NOINTEGRALHEIGHT | LBS_OWNERDRAWFIXED | LBS_HASSTRINGS)
                            as u32,
                ));
                SendMessageW(dialog.list.get(), LB_SETITEMHEIGHT, 0, dialog.px(32) as _);
                dialog.control(
                    hwnd,
                    "BUTTON",
                    "Отмена",
                    CANCEL,
                    dialog.rect(425, 346, 520, 378),
                    BS_OWNERDRAW as _,
                );
                dialog.start.set(dialog.control(
                    hwnd,
                    "BUTTON",
                    "Начать демонстрацию",
                    START,
                    dialog.rect(530, 346, 705, 378),
                    BS_OWNERDRAW as _,
                ));
                dialog.control(
                    hwnd,
                    "BUTTON",
                    "Передавать звук",
                    SOUND,
                    dialog.rect(20, 346, 214, 378),
                    BS_OWNERDRAW as _,
                );
                dialog.reload(hwnd, 0);
                0
            }
            WM_COMMAND => {
                match wparam as u16 {
                    WINDOWS => dialog.reload(hwnd, 0),
                    MONITORS => dialog.reload(hwnd, 1),
                    SOURCES if (wparam >> 16) as u16 == LBN_SELCHANGE as u16 => {
                        dialog.refresh(hwnd)
                    }
                    START => {
                        dialog.result.set(dialog.selected().map(|entry| Selection {
                            source: entry.source,
                            sound: dialog.sound.get(),
                        }));
                        if dialog.result.get().is_some() {
                            dialog.closing.set(true);
                        }
                    }
                    CANCEL => dialog.closing.set(true),
                    SOUND => {
                        dialog.sound.set(!dialog.sound.get());
                        InvalidateRect(GetDlgItem(hwnd, SOUND.into()), std::ptr::null(), 0);
                    }
                    _ => {}
                }
                0
            }
            WM_CLOSE => {
                dialog.closing.set(true);
                0
            }
            WM_DRAWITEM => {
                let draw = &*(lparam as *const DRAWITEMSTRUCT);
                let (title, selected) = match draw.CtlID as u16 {
                    WINDOWS => ("Окна", dialog.current.get() == 0),
                    MONITORS => ("Экраны", dialog.current.get() == 1),
                    START => ("Начать демонстрацию", false),
                    CANCEL => ("Отмена", false),
                    SOUND if dialog.sound.get() => ("☑  Передавать звук", true),
                    SOUND => ("☐  Передавать звук", false),
                    SOURCES => {
                        let Some(entry) =
                            dialog.tabs[dialog.current.get()].get(draw.itemID as usize)
                        else {
                            return 1;
                        };
                        let selected = draw.itemState & ODS_SELECTED != 0;
                        fill(
                            draw.hDC,
                            &draw.rcItem,
                            if selected { SELECTED } else { SURFACE },
                        );
                        let mut rect = draw.rcItem;
                        InflateRect(&mut rect, -dialog.px(10), 0);
                        SelectObject(draw.hDC, dialog.font);
                        label(
                            draw.hDC,
                            &entry.name,
                            rect,
                            if selected { ACCENT } else { TEXT },
                            DT_LEFT,
                        );
                        if draw.itemState & ODS_FOCUS != 0 {
                            DrawFocusRect(draw.hDC, &draw.rcItem);
                        }
                        return 1;
                    }
                    _ => return 0,
                };
                let primary = draw.CtlID as u16 == START && draw.itemState & ODS_DISABLED == 0;
                let brush = CreateSolidBrush(if selected { ACCENT } else { EDGE });
                FrameRect(draw.hDC, &draw.rcItem, brush);
                DeleteObject(brush);
                let mut rect = draw.rcItem;
                InflateRect(&mut rect, -1, -1);
                fill(
                    draw.hDC,
                    &rect,
                    if primary {
                        ACCENT
                    } else if selected || draw.itemState & ODS_SELECTED != 0 {
                        SELECTED
                    } else {
                        SURFACE
                    },
                );
                SelectObject(draw.hDC, dialog.font);
                label(
                    draw.hDC,
                    title,
                    rect,
                    if primary {
                        BG
                    } else if draw.itemState & ODS_DISABLED != 0 {
                        MUTED
                    } else {
                        TEXT
                    },
                    DT_CENTER,
                );
                if draw.itemState & ODS_FOCUS != 0 {
                    InflateRect(&mut rect, -2, -2);
                    DrawFocusRect(draw.hDC, &rect);
                }
                1
            }
            WM_CTLCOLORLISTBOX => {
                SetTextColor(wparam as _, TEXT);
                SetBkColor(wparam as _, SURFACE);
                dialog.surface as _
            }
            WM_PAINT => {
                let mut paint = PAINTSTRUCT::default();
                let dc = BeginPaint(hwnd, &mut paint);
                FillRect(dc, &paint.rcPaint, dialog.bg);
                SelectObject(dc, dialog.heading_font);
                label(
                    dc,
                    "Демонстрация экрана",
                    dialog.rect(20, 16, 705, 51),
                    TEXT,
                    DT_LEFT,
                );
                let area = dialog.rect(350, 115, 705, 307);
                fill(dc, &area, SURFACE);
                SelectObject(dc, dialog.font);
                if let Some(entry) = dialog.selected() {
                    if !entry.bitmap.is_null() {
                        let memory = CreateCompatibleDC(dc);
                        let old = SelectObject(memory, entry.bitmap);
                        if let Source::Monitor(monitor) = entry.source {
                            let rect = fit(
                                area,
                                monitor.width().unwrap_or(480) as i32,
                                monitor.height().unwrap_or(270) as i32,
                            );
                            SetStretchBltMode(dc, HALFTONE);
                            StretchBlt(
                                dc,
                                rect.left,
                                rect.top,
                                rect.right - rect.left,
                                rect.bottom - rect.top,
                                memory,
                                0,
                                0,
                                480,
                                270,
                                SRCCOPY,
                            );
                        }
                        SelectObject(memory, old);
                        DeleteDC(memory);
                    } else if dialog.thumbnail.get() == 0 {
                        label(dc, "Предпросмотр недоступен", area, MUTED, DT_CENTER);
                    }
                    label(
                        dc,
                        &entry.name,
                        dialog.rect(350, 309, 705, 332),
                        MUTED,
                        DT_LEFT,
                    );
                } else {
                    label(dc, "Нет доступных источников", area, MUTED, DT_CENTER);
                }
                EndPaint(hwnd, &paint);
                0
            }
            WM_DESTROY => {
                let thumbnail = dialog.thumbnail.replace(0);
                if thumbnail != 0 {
                    DwmUnregisterThumbnail(thumbnail);
                }
                0
            }
            WM_NCDESTROY => {
                SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0);
                DefWindowProcW(hwnd, msg, wparam, lparam)
            }
            _ => DefWindowProcW(hwnd, msg, wparam, lparam),
        }
    }
}
