use super::{CAPTURE_ERROR, ScreenSharePreset, Selection, Source};
use std::{
    cell::{Cell, RefCell},
    mem::size_of,
    ptr::null_mut,
    sync::OnceLock,
};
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
const WINDOWS: u16 = 101;
const MONITORS: u16 = 102;
const SOURCES: u16 = 103;
const START: u16 = 104;
const CANCEL: u16 = 105;
const SOUND: u16 = 106;
const FPS_15: u16 = 107;
const FPS_30: u16 = 108;
const FPS_60: u16 = 109;
const FPS_OPTIONS: [(u16, ScreenSharePreset, &str); 3] = [
    (FPS_15, ScreenSharePreset::Fps15, "1080p · 15 fps"),
    (FPS_30, ScreenSharePreset::Fps30, "1080p · 30 fps"),
    (FPS_60, ScreenSharePreset::Fps60, "1080p · 60 fps"),
];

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

#[derive(Clone, Copy)]
struct PickerLayout {
    client: RECT,
    heading: RECT,
    windows_tab: RECT,
    monitors_tab: RECT,
    sources_list: RECT,
    preview: RECT,
    source_name: RECT,
    quality_label: RECT,
    fps_15: RECT,
    fps_30: RECT,
    fps_60: RECT,
    sound: RECT,
    cancel: RECT,
    start: RECT,
}

const fn picker_layout(dpi: i32) -> PickerLayout {
    PickerLayout {
        client: scaled_rect(dpi, 0, 0, 726, 444),
        heading: scaled_rect(dpi, 20, 16, 705, 51),
        windows_tab: scaled_rect(dpi, 20, 65, 110, 97),
        monitors_tab: scaled_rect(dpi, 118, 65, 218, 97),
        sources_list: scaled_rect(dpi, 20, 115, 332, 332),
        preview: scaled_rect(dpi, 350, 115, 705, 307),
        source_name: scaled_rect(dpi, 350, 309, 705, 332),
        quality_label: scaled_rect(dpi, 20, 344, 110, 376),
        fps_15: scaled_rect(dpi, 118, 344, 246, 376),
        fps_30: scaled_rect(dpi, 254, 344, 382, 376),
        fps_60: scaled_rect(dpi, 390, 344, 518, 376),
        sound: scaled_rect(dpi, 20, 392, 214, 424),
        cancel: scaled_rect(dpi, 425, 392, 520, 424),
        start: scaled_rect(dpi, 530, 392, 705, 424),
    }
}

fn fps_for_control(id: u16) -> Option<ScreenSharePreset> {
    FPS_OPTIONS
        .iter()
        .find_map(|&(control_id, preset, _)| (control_id == id).then_some(preset))
}

fn fps_label(id: u16) -> Option<&'static str> {
    FPS_OPTIONS
        .iter()
        .find_map(|&(control_id, _, title)| (control_id == id).then_some(title))
}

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
    result: RefCell<Option<Selection>>,
    closing: Cell<bool>,
    sound: Cell<bool>,
    fps: Cell<ScreenSharePreset>,
    dpi: i32,
}

impl Dialog {
    fn px(&self, n: i32) -> i32 {
        scale_px(n, self.dpi)
    }

    fn layout(&self) -> PickerLayout {
        picker_layout(self.dpi)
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
                    let area = self.layout().preview;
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
            let candidate = unsafe { inspect_window(window.as_raw_hwnd(), name.clone(), None) };
            is_capturable_window(&candidate).then_some(())?;
            Some(Entry {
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
            result: RefCell::new(None),
            closing: Cell::new(false),
            sound: Cell::new(false),
            fps: Cell::new(ScreenSharePreset::default()),
            bg: CreateSolidBrush(BG),
            surface: CreateSolidBrush(SURFACE),
            dpi: GetDpiForWindow(owner).max(96) as i32,
        };
        dialog.font = font(dialog.px(15), 400, family);
        dialog.heading_font = font(dialog.px(23), 600, family);
        let style = WS_CAPTION | WS_SYSMENU;
        let mut rect = dialog.layout().client;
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
        Ok(dialog
            .result
            .borrow_mut()
            .take()
            .filter(|_| !*cancel.borrow()))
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
                let layout = dialog.layout();
                dialog.control(
                    hwnd,
                    "BUTTON",
                    "Окна",
                    WINDOWS,
                    layout.windows_tab,
                    BS_OWNERDRAW as _,
                );
                dialog.control(
                    hwnd,
                    "BUTTON",
                    "Экраны",
                    MONITORS,
                    layout.monitors_tab,
                    BS_OWNERDRAW as _,
                );
                dialog.list.set(dialog.control(
                    hwnd,
                    "LISTBOX",
                    "",
                    SOURCES,
                    layout.sources_list,
                    WS_VSCROLL
                        | (LBS_NOTIFY | LBS_NOINTEGRALHEIGHT | LBS_OWNERDRAWFIXED | LBS_HASSTRINGS)
                            as u32,
                ));
                SendMessageW(dialog.list.get(), LB_SETITEMHEIGHT, 0, dialog.px(32) as _);
                for (id, _, title) in FPS_OPTIONS {
                    let area = match id {
                        FPS_15 => layout.fps_15,
                        FPS_30 => layout.fps_30,
                        _ => layout.fps_60,
                    };
                    dialog.control(hwnd, "BUTTON", title, id, area, BS_OWNERDRAW as _);
                }
                dialog.control(
                    hwnd,
                    "BUTTON",
                    "Передавать звук",
                    SOUND,
                    layout.sound,
                    BS_OWNERDRAW as _,
                );
                dialog.control(
                    hwnd,
                    "BUTTON",
                    "Отмена",
                    CANCEL,
                    layout.cancel,
                    BS_OWNERDRAW as _,
                );
                dialog.start.set(dialog.control(
                    hwnd,
                    "BUTTON",
                    "Начать демонстрацию",
                    START,
                    layout.start,
                    BS_OWNERDRAW as _,
                ));
                dialog.reload(hwnd, 0);
                0
            }
            WM_COMMAND => {
                let id = wparam as u16;
                match id {
                    WINDOWS => dialog.reload(hwnd, 0),
                    MONITORS => dialog.reload(hwnd, 1),
                    SOURCES if (wparam >> 16) as u16 == LBN_SELCHANGE as u16 => {
                        dialog.refresh(hwnd)
                    }
                    START => {
                        let selection = dialog.selected().map(|entry| Selection {
                            source: entry.source,
                            sound: dialog.sound.get(),
                            preset: dialog.fps.get(),
                            title: entry.name.clone(),
                        });
                        if selection.is_some() {
                            *dialog.result.borrow_mut() = selection;
                            dialog.closing.set(true);
                        }
                    }
                    CANCEL => dialog.closing.set(true),
                    SOUND => {
                        dialog.sound.set(!dialog.sound.get());
                        InvalidateRect(GetDlgItem(hwnd, SOUND.into()), std::ptr::null(), 0);
                    }
                    _ => {
                        if let Some(preset) = fps_for_control(id) {
                            dialog.fps.set(preset);
                            for (fps_id, _, _) in FPS_OPTIONS {
                                InvalidateRect(
                                    GetDlgItem(hwnd, fps_id.into()),
                                    std::ptr::null(),
                                    0,
                                );
                            }
                        }
                    }
                }
                0
            }
            WM_CLOSE => {
                dialog.closing.set(true);
                0
            }
            WM_DRAWITEM => {
                let draw = &*(lparam as *const DRAWITEMSTRUCT);
                let control_id = draw.CtlID as u16;
                let (title, selected) = match control_id {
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
                    _ => {
                        let (Some(title), Some(preset)) =
                            (fps_label(control_id), fps_for_control(control_id))
                        else {
                            return 0;
                        };
                        (title, dialog.fps.get() == preset)
                    }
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
                let layout = dialog.layout();
                FillRect(dc, &paint.rcPaint, dialog.bg);
                SelectObject(dc, dialog.heading_font);
                label(dc, "Демонстрация экрана", layout.heading, TEXT, DT_LEFT);
                let area = layout.preview;
                fill(dc, &area, SURFACE);
                SelectObject(dc, dialog.font);
                label(dc, "Качество", layout.quality_label, MUTED, DT_LEFT);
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
                    label(dc, &entry.name, layout.source_name, MUTED, DT_LEFT);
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
    fn picker_fps_layout_scales_without_overlaps_and_defaults_to_30_fps() {
        assert_eq!(ScreenSharePreset::default(), ScreenSharePreset::Fps30);
        assert_eq!(fps_for_control(FPS_15), Some(ScreenSharePreset::Fps15));
        assert_eq!(fps_for_control(FPS_30), Some(ScreenSharePreset::Fps30));
        assert_eq!(fps_for_control(FPS_60), Some(ScreenSharePreset::Fps60));
        assert_eq!(fps_label(FPS_15), Some("1080p · 15 fps"));
        assert_eq!(fps_label(FPS_30), Some("1080p · 30 fps"));
        assert_eq!(fps_label(FPS_60), Some("1080p · 60 fps"));

        let overlaps = |a: RECT, b: RECT| {
            a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom
        };

        for dpi in [96, 120, 144, 192] {
            let layout = picker_layout(dpi);
            let boxes = [
                ("heading", layout.heading),
                ("windows_tab", layout.windows_tab),
                ("monitors_tab", layout.monitors_tab),
                ("sources_list", layout.sources_list),
                ("preview", layout.preview),
                ("source_name", layout.source_name),
                ("quality_label", layout.quality_label),
                ("fps_15", layout.fps_15),
                ("fps_30", layout.fps_30),
                ("fps_60", layout.fps_60),
                ("sound", layout.sound),
                ("cancel", layout.cancel),
                ("start", layout.start),
            ];
            for (name, rect) in boxes {
                assert!(rect.right > rect.left, "{name} width invalid at dpi {dpi}");
                assert!(rect.bottom > rect.top, "{name} height invalid at dpi {dpi}");
                assert!(
                    rect.left >= layout.client.left
                        && rect.top >= layout.client.top
                        && rect.right <= layout.client.right
                        && rect.bottom <= layout.client.bottom,
                    "{name} out of bounds at dpi {dpi}: ({}, {}, {}, {}) vs ({}, {}, {}, {})",
                    rect.left,
                    rect.top,
                    rect.right,
                    rect.bottom,
                    layout.client.left,
                    layout.client.top,
                    layout.client.right,
                    layout.client.bottom,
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
        }
    }
}
