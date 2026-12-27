use super::{CAPTURE_ERROR, ScreenFrame, video};
use livekit::webrtc::prelude::I420Buffer;
use std::{
    ffi::c_void,
    ptr::null_mut,
    sync::{Arc, mpsc},
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};
use tokio::sync::watch;
use windows_capture::monitor::Monitor;
use windows_sys::Win32::{
    Graphics::Gdi::*,
    UI::WindowsAndMessaging::{
        CURSOR_SHOWING, CURSORINFO, DI_NORMAL, DrawIconEx, GetCursorInfo, GetIconInfo, ICONINFO,
    },
};

pub(super) struct Capture {
    stop: mpsc::Sender<()>,
    worker: JoinHandle<()>,
}

impl Capture {
    pub(super) fn start(
        monitor: Monitor,
        frame_interval: Duration,
        output: watch::Sender<ScreenFrame>,
    ) -> Result<Self, &'static str> {
        let (stop, stopped) = mpsc::channel();
        let (ready, started) = mpsc::sync_channel(0);
        let worker = thread::Builder::new()
            .name("screen-share-monitor".into())
            .spawn(move || {
                let Ok(mut monitor) = MonitorCapture::new(monitor) else {
                    return;
                };
                let mut next = Instant::now();
                let Ok(first) = monitor.frame() else {
                    return;
                };
                if ready.send(()).is_err() {
                    return;
                }
                output.send_replace(Some(Arc::new(first)));
                while !output.is_closed() {
                    let now = Instant::now();
                    next = (next + frame_interval).max(now);
                    if stopped.recv_timeout(next - now) != Err(mpsc::RecvTimeoutError::Timeout) {
                        break;
                    }
                    let Ok(frame) = monitor.frame() else {
                        break;
                    };
                    output.send_replace(Some(Arc::new(frame)));
                }
            })
            .map_err(|_| CAPTURE_ERROR)?;
        started
            .recv_timeout(Duration::from_secs(2))
            .map_err(|_| CAPTURE_ERROR)?;
        Ok(Self { stop, worker })
    }

    pub(super) fn is_finished(&self) -> bool {
        self.worker.is_finished()
    }

    pub(super) fn stop(self) {
        drop(self.stop);
        let _ = self.worker.join();
    }
}

#[derive(PartialEq, Eq)]
struct MonitorRegion {
    device: [u16; 32],
    left: i32,
    top: i32,
    width: i32,
    height: i32,
}

impl MonitorRegion {
    fn read(monitor: Monitor) -> Result<Self, &'static str> {
        let mut info = MONITORINFOEXW::default();
        info.monitorInfo.cbSize = size_of::<MONITORINFOEXW>() as u32;
        if unsafe { GetMonitorInfoW(monitor.as_raw_hmonitor().cast(), &mut info.monitorInfo) } == 0
        {
            return Err(CAPTURE_ERROR);
        }
        let rect = info.monitorInfo.rcMonitor;
        Ok(Self {
            device: info.szDevice,
            left: rect.left,
            top: rect.top,
            width: rect.right - rect.left,
            height: rect.bottom - rect.top,
        })
    }
}

struct DesktopDc(HDC);

impl Drop for DesktopDc {
    fn drop(&mut self) {
        unsafe { ReleaseDC(null_mut(), self.0) };
    }
}

struct MemoryDc(HDC);

impl Drop for MemoryDc {
    fn drop(&mut self) {
        unsafe { DeleteDC(self.0) };
    }
}

struct Bitmap(HBITMAP);

impl Drop for Bitmap {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { DeleteObject(self.0) };
        }
    }
}

struct MonitorCapture {
    monitor: Monitor,
    region: MonitorRegion,
    desktop: DesktopDc,
    memory: MemoryDc,
    _bitmap: Bitmap,
    previous_bitmap: HGDIOBJ,
    pixels: *mut c_void,
    width: u32,
    height: u32,
}

impl Drop for MonitorCapture {
    fn drop(&mut self) {
        unsafe { SelectObject(self.memory.0, self.previous_bitmap) };
    }
}

impl MonitorCapture {
    fn new(monitor: Monitor) -> Result<Self, &'static str> {
        let region = MonitorRegion::read(monitor)?;
        let width = u32::try_from(region.width).map_err(|_| CAPTURE_ERROR)?;
        let height = u32::try_from(region.height).map_err(|_| CAPTURE_ERROR)?;
        let (width, height) = video::target_dimensions(width, height).ok_or(CAPTURE_ERROR)?;
        let desktop = DesktopDc(unsafe { GetDC(null_mut()) });
        if desktop.0.is_null() {
            return Err(CAPTURE_ERROR);
        }
        let memory = MemoryDc(unsafe { CreateCompatibleDC(desktop.0) });
        if memory.0.is_null() {
            return Err(CAPTURE_ERROR);
        }
        let mut pixels = null_mut();
        let info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: width as i32,
                biHeight: -(height as i32),
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB,
                ..Default::default()
            },
            ..Default::default()
        };
        let bitmap = Bitmap(unsafe {
            CreateDIBSection(memory.0, &info, DIB_RGB_COLORS, &mut pixels, null_mut(), 0)
        });
        if bitmap.0.is_null() || pixels.is_null() {
            return Err(CAPTURE_ERROR);
        }
        unsafe {
            if SetStretchBltMode(memory.0, HALFTONE) == 0
                || SetBrushOrgEx(memory.0, 0, 0, null_mut()) == 0
            {
                return Err(CAPTURE_ERROR);
            }
        }
        let previous_bitmap = unsafe { SelectObject(memory.0, bitmap.0) };
        if previous_bitmap.is_null() {
            return Err(CAPTURE_ERROR);
        }
        Ok(Self {
            monitor,
            region,
            desktop,
            memory,
            _bitmap: bitmap,
            previous_bitmap,
            pixels,
            width,
            height,
        })
    }

    fn frame(&mut self) -> Result<I420Buffer, &'static str> {
        if MonitorRegion::read(self.monitor)? != self.region {
            return Err(CAPTURE_ERROR);
        }
        let copied = unsafe {
            StretchBlt(
                self.memory.0,
                0,
                0,
                self.width as i32,
                self.height as i32,
                self.desktop.0,
                self.region.left,
                self.region.top,
                self.region.width,
                self.region.height,
                SRCCOPY | CAPTUREBLT,
            )
        };
        if copied == 0 {
            return Err(CAPTURE_ERROR);
        }
        self.draw_cursor();
        if unsafe { GdiFlush() } == 0 || MonitorRegion::read(self.monitor)? != self.region {
            return Err(CAPTURE_ERROR);
        }
        let stride = self.width * 4;
        let bytes = (stride * self.height) as usize;
        let pixels = unsafe { std::slice::from_raw_parts(self.pixels.cast(), bytes) };
        Ok(video::bgra_to_i420(pixels, stride, self.width, self.height))
    }

    fn draw_cursor(&self) {
        let mut cursor = CURSORINFO {
            cbSize: size_of::<CURSORINFO>() as u32,
            ..Default::default()
        };
        if unsafe { GetCursorInfo(&mut cursor) } == 0 || cursor.flags & CURSOR_SHOWING == 0 {
            return;
        }
        let x = cursor.ptScreenPos.x - self.region.left;
        let y = cursor.ptScreenPos.y - self.region.top;
        if !(0..self.region.width).contains(&x) || !(0..self.region.height).contains(&y) {
            return;
        }
        let mut info = ICONINFO::default();
        if unsafe { GetIconInfo(cursor.hCursor, &mut info) } == 0 {
            return;
        }
        let mask = Bitmap(info.hbmMask);
        let color = Bitmap(info.hbmColor);
        let monochrome = color.0.is_null();
        let handle = if monochrome { mask.0 } else { color.0 };
        let mut bitmap = BITMAP::default();
        if unsafe { GetObjectW(handle, size_of::<BITMAP>() as i32, (&raw mut bitmap).cast()) } == 0
        {
            return;
        }
        let scale_x =
            |x: i32| (x as f64 * self.width as f64 / self.region.width as f64).round() as i32;
        let scale_y =
            |y: i32| (y as f64 * self.height as f64 / self.region.height as f64).round() as i32;
        let cursor_height = if monochrome {
            bitmap.bmHeight / 2
        } else {
            bitmap.bmHeight
        };
        unsafe {
            DrawIconEx(
                self.memory.0,
                scale_x(x - info.xHotspot as i32),
                scale_y(y - info.yHotspot as i32),
                cursor.hCursor,
                scale_x(bitmap.bmWidth).max(1),
                scale_y(cursor_height).max(1),
                0,
                null_mut(),
                DI_NORMAL,
            )
        };
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use livekit::webrtc::prelude::VideoBuffer;

    #[test]
    #[ignore = "requires an interactive Windows desktop"]
    fn publishes_frames_from_a_monitor_without_wgc() {
        let monitor = Monitor::primary().unwrap();
        let region = MonitorRegion::read(monitor).unwrap();
        let size = video::target_dimensions(region.width as u32, region.height as u32).unwrap();
        let (output, mut frames) = watch::channel(None);
        let capture = Capture::start(monitor, Duration::from_millis(32), output).unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .unwrap();
        runtime.block_on(async {
            for _ in 0..2 {
                tokio::time::timeout(Duration::from_secs(2), frames.changed())
                    .await
                    .unwrap()
                    .unwrap();
                let frame = frames.borrow_and_update();
                let frame = frame.as_ref().unwrap();
                assert_eq!((frame.width(), frame.height()), size);
            }
        });
        capture.stop();
    }
}
