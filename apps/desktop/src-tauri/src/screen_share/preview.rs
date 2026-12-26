use base64::{Engine, engine::general_purpose::STANDARD};
use image::{ColorType, codecs::jpeg::JpegEncoder};
use livekit::webrtc::prelude::{I420Buffer, VideoBuffer};
use protocol::native::{SCREEN_SHARE_PREVIEW_EVENT, ScreenSharePreview};
use protocol::voice::MAX_SCREEN_SHARE_TITLE_LENGTH;
use std::time::Duration;
use tauri::{AppHandle, Emitter, EventTarget};
use tokio::sync::watch;

pub(super) const PREVIEW_MAX_WIDTH: u32 = 320;
pub(super) const PREVIEW_MAX_HEIGHT: u32 = 180;
pub(super) const PREVIEW_MAX_BYTES: usize = 64 * 1024;
pub(super) const PREVIEW_INTERVAL: Duration = Duration::from_secs(12);
const JPEG_QUALITIES: [u8; 3] = [75, 55, 40];

pub(super) fn sanitize_title(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|ch| if ch.is_control() { ' ' } else { ch })
        .collect();
    let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        return "Экран".to_owned();
    }
    collapsed
        .chars()
        .take(MAX_SCREEN_SHARE_TITLE_LENGTH)
        .collect()
}

pub(super) fn preview_dimensions(width: u32, height: u32) -> Option<(u32, u32)> {
    if width == 0 || height == 0 {
        return None;
    }
    if width <= PREVIEW_MAX_WIDTH && height <= PREVIEW_MAX_HEIGHT {
        return Some((width, height));
    }
    let scale = (f64::from(PREVIEW_MAX_WIDTH) / f64::from(width))
        .min(f64::from(PREVIEW_MAX_HEIGHT) / f64::from(height));
    let out_w = ((f64::from(width) * scale).round() as u32).clamp(1, PREVIEW_MAX_WIDTH);
    let out_h = ((f64::from(height) * scale).round() as u32).clamp(1, PREVIEW_MAX_HEIGHT);
    Some((out_w, out_h))
}

#[allow(clippy::too_many_arguments)]
pub(super) fn encode_i420_preview(
    y_plane: &[u8],
    u_plane: &[u8],
    v_plane: &[u8],
    stride_y: u32,
    stride_u: u32,
    stride_v: u32,
    width: u32,
    height: u32,
) -> Option<Vec<u8>> {
    let (dst_w, dst_h) = preview_dimensions(width, height)?;
    let (sw, sh) = (width as usize, height as usize);
    let (sy_stride, su_stride, sv_stride) =
        (stride_y as usize, stride_u as usize, stride_v as usize);
    let chroma_w = sw.div_ceil(2);
    let chroma_h = sh.div_ceil(2);
    if y_plane.len() < sy_stride.checked_mul(sh)?
        || u_plane.len() < su_stride.checked_mul(chroma_h)?
        || v_plane.len() < sv_stride.checked_mul(chroma_h)?
        || sy_stride < sw
        || su_stride < chroma_w
        || sv_stride < chroma_w
    {
        return None;
    }

    let mut rgb = vec![0u8; (dst_w as usize) * (dst_h as usize) * 3];
    for dy in 0..dst_h as usize {
        let y0 = dy * sh / dst_h as usize;
        let y1 = ((dy + 1) * sh / dst_h as usize).max(y0 + 1).min(sh);
        for dx in 0..dst_w as usize {
            let x0 = dx * sw / dst_w as usize;
            let x1 = ((dx + 1) * sw / dst_w as usize).max(x0 + 1).min(sw);

            // Sample up to a 4x4 grid inside the source box to keep downscaling fast and crisp.
            let step_y = ((y1 - y0) / 4).max(1);
            let step_x = ((x1 - x0) / 4).max(1);
            let mut sum_r = 0u64;
            let mut sum_g = 0u64;
            let mut sum_b = 0u64;
            let mut count = 0u64;
            let mut sy = y0;
            while sy < y1 {
                let y_row = sy * sy_stride;
                let uv_row = (sy / 2) * su_stride;
                let v_row = (sy / 2) * sv_stride;
                let mut sx = x0;
                while sx < x1 {
                    let yv = i32::from(y_plane[y_row + sx]);
                    let uv = i32::from(u_plane[uv_row + sx / 2]);
                    let vv = i32::from(v_plane[v_row + sx / 2]);
                    let c = yv - 16;
                    let d = uv - 128;
                    let e = vv - 128;
                    let r = ((298 * c + 409 * e + 128) >> 8).clamp(0, 255) as u64;
                    let g = ((298 * c - 100 * d - 208 * e + 128) >> 8).clamp(0, 255) as u64;
                    let b = ((298 * c + 516 * d + 128) >> 8).clamp(0, 255) as u64;
                    sum_r += r;
                    sum_g += g;
                    sum_b += b;
                    count += 1;
                    sx += step_x;
                }
                sy += step_y;
            }
            let out_idx = (dy * dst_w as usize + dx) * 3;
            let denom = count.max(1);
            rgb[out_idx] = (sum_r / denom) as u8;
            rgb[out_idx + 1] = (sum_g / denom) as u8;
            rgb[out_idx + 2] = (sum_b / denom) as u8;
        }
    }

    for quality in JPEG_QUALITIES {
        let mut out = Vec::new();
        let mut encoder = JpegEncoder::new_with_quality(&mut out, quality);
        if encoder
            .encode(&rgb, dst_w, dst_h, ColorType::Rgb8.into())
            .is_ok()
            && !out.is_empty()
            && out.len() <= PREVIEW_MAX_BYTES
        {
            return Some(out);
        }
    }
    None
}

fn encode_buffer(buffer: &I420Buffer) -> Option<Vec<u8>> {
    let (width, height) = (buffer.width(), buffer.height());
    let (stride_y, stride_u, stride_v) = buffer.strides();
    let (y, u, v) = buffer.data();
    encode_i420_preview(y, u, v, stride_y, stride_u, stride_v, width, height)
}

async fn emit_preview_frame(app: &AppHandle, share_id: &str, buffer: std::sync::Arc<I420Buffer>) {
    let encoded = tauri::async_runtime::spawn_blocking(move || encode_buffer(buffer.as_ref()))
        .await
        .ok()
        .flatten();
    let Some(bytes) = encoded else {
        return;
    };
    let _ = app.emit_to(
        EventTarget::webview(crate::desktop::MAIN),
        SCREEN_SHARE_PREVIEW_EVENT,
        ScreenSharePreview {
            id: share_id.to_owned(),
            mime: "image/jpeg".to_owned(),
            data_base64: STANDARD.encode(bytes),
        },
    );
}

pub(super) async fn run_preview_loop(
    app: AppHandle,
    share_id: String,
    first_buffer: std::sync::Arc<I420Buffer>,
    frames: watch::Receiver<Option<std::sync::Arc<I420Buffer>>>,
    mut cancel: watch::Receiver<bool>,
    mut stop: watch::Receiver<bool>,
) {
    tokio::select! {
        biased;
        () = super::stop_requested(&mut cancel, &mut stop) => return,
        () = emit_preview_frame(&app, &share_id, first_buffer) => {}
    }

    let mut timer = tokio::time::interval_at(
        tokio::time::Instant::now() + PREVIEW_INTERVAL,
        PREVIEW_INTERVAL,
    );
    timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

    loop {
        tokio::select! {
            biased;
            () = super::stop_requested(&mut cancel, &mut stop) => return,
            _ = timer.tick() => {}
        }
        let latest = frames.borrow().clone();
        let Some(buffer) = latest else {
            continue;
        };
        tokio::select! {
            biased;
            () = super::stop_requested(&mut cancel, &mut stop) => return,
            () = emit_preview_frame(&app, &share_id, buffer) => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::ImageFormat;

    #[test]
    fn preview_dimensions_preserve_aspect_ratio_without_upscaling() {
        assert_eq!(preview_dimensions(0, 1080), None);
        assert_eq!(preview_dimensions(1920, 0), None);
        assert_eq!(preview_dimensions(1920, 1080), Some((320, 180)));
        assert_eq!(preview_dimensions(3840, 2160), Some((320, 180)));
        assert_eq!(preview_dimensions(1440, 1080), Some((240, 180)));
        assert_eq!(preview_dimensions(3440, 1440), Some((320, 134)));
        assert_eq!(preview_dimensions(1080, 1920), Some((101, 180)));
        assert_eq!(preview_dimensions(200, 120), Some((200, 120)));
        assert_eq!(preview_dimensions(320, 180), Some((320, 180)));
    }

    #[test]
    fn sanitize_title_strips_controls_collapses_whitespace_and_truncates() {
        assert_eq!(sanitize_title(""), "Экран");
        assert_eq!(sanitize_title("  \n\t  "), "Экран");
        assert_eq!(
            sanitize_title("VS\nCode\t  —  xeoncraft"),
            "VS Code — xeoncraft"
        );
        let long = "a".repeat(200);
        assert_eq!(
            sanitize_title(&long).chars().count(),
            MAX_SCREEN_SHARE_TITLE_LENGTH
        );
    }

    #[test]
    fn encode_i420_preview_produces_valid_bounded_jpeg() {
        let (width, height) = (640u32, 360u32);
        let cw = width.div_ceil(2);
        let ch = height.div_ceil(2);
        // Solid greenish BT.601 studio color (Y=149, U=43, V=21 -> bright green).
        let y = vec![149u8; (width * height) as usize];
        let u = vec![43u8; (cw * ch) as usize];
        let v = vec![21u8; (cw * ch) as usize];
        let encoded = encode_i420_preview(&y, &u, &v, width, cw, cw, width, height)
            .expect("JPEG preview should encode");
        assert!(encoded.starts_with(&[0xFF, 0xD8, 0xFF]));
        assert!(encoded.len() <= PREVIEW_MAX_BYTES);
        assert_eq!(image::guess_format(&encoded).unwrap(), ImageFormat::Jpeg);
        let decoded = image::load_from_memory(&encoded).unwrap().to_rgb8();
        assert_eq!(decoded.dimensions(), (320, 180));
        let center = decoded.get_pixel(160, 90);
        assert!(
            center[1] > center[0] && center[1] > center[2],
            "expected green pixel, got {center:?}"
        );
    }

    #[test]
    fn encode_i420_preview_rejects_short_planes() {
        assert!(encode_i420_preview(&[0; 10], &[0; 4], &[0; 4], 32, 16, 16, 32, 32).is_none());
    }
}
