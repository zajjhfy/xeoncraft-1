use crate::{background, desktop::SHELL, profile};
use protocol::native::{AppIconId, AppIconPreference, NativeError};
use std::{fs, path::PathBuf, sync::Mutex};
use tauri::{App, AppHandle, Manager, State, image::Image};

#[cfg(windows)]
mod shortcuts;

const ICON_SIZE: u32 = 64;
const VIEWBOX: f64 = 38.0;
const CORNER_RADIUS: f64 = 10.0;
const SPEAKING_INSET: f64 = 2.6;
const SPEAKING_RIM: f64 = 2.4;
const BORDER_WIDTH: f64 = 2.2;
const GLYPH_OFFSET: f64 = 9.031;
const GLYPH_SIZE: f64 = 19.938;
const GLYPH_STEP: f64 = 3.625;
const GLYPH_BLOCK: f64 = 5.438;
const SAMPLES: u32 = 4;

type Rgb = [u8; 3];

struct IconPalette {
    bg: Rgb,
    border: Option<Rgb>,
    fg: Rgb,
}

fn preset_palette(icon: AppIconId) -> IconPalette {
    match icon {
        AppIconId::Forest => IconPalette {
            bg: [0xd0, 0xf7, 0x89],
            border: None,
            fg: [0x17, 0x21, 0x12],
        },
        AppIconId::Contrast => IconPalette {
            bg: [0x09, 0x0c, 0x0a],
            border: Some([0xd0, 0xf7, 0x89]),
            fg: [0xd0, 0xf7, 0x89],
        },
        AppIconId::Oled => IconPalette {
            bg: [0x00, 0x00, 0x00],
            border: Some([0x2f, 0x3a, 0x32]),
            fg: [0xc8, 0xf5, 0x7c],
        },
        AppIconId::Graphite => IconPalette {
            bg: [0x21, 0x23, 0x27],
            border: Some([0x48, 0x4e, 0x5a]),
            fg: [0x93, 0xc5, 0xfd],
        },
        AppIconId::Midnight => IconPalette {
            bg: [0x17, 0x20, 0x33],
            border: Some([0x38, 0x4c, 0x72]),
            fg: [0x7d, 0xd3, 0xfc],
        },
        AppIconId::Amber => IconPalette {
            bg: [0x26, 0x1f, 0x19],
            border: Some([0x5c, 0x4a, 0x3a]),
            fg: [0xf6, 0xbe, 0x68],
        },
        AppIconId::LightForest => IconPalette {
            bg: [0x2d, 0x6a, 0x32],
            border: None,
            fg: [0xff, 0xff, 0xff],
        },
        AppIconId::LightContrast => IconPalette {
            bg: [0xff, 0xff, 0xff],
            border: Some([0x1b, 0x59, 0x22]),
            fg: [0x1b, 0x59, 0x22],
        },
    }
}

fn parse_hex_rgb(raw: &str) -> Option<(Rgb, String)> {
    let trimmed = raw.trim();
    let hex = trimmed.strip_prefix('#').unwrap_or(trimmed);
    if hex.len() != 6 || !hex.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return None;
    }
    let r = u8::from_str_radix(&hex[0..2], 16).ok()?;
    let g = u8::from_str_radix(&hex[2..4], 16).ok()?;
    let b = u8::from_str_radix(&hex[4..6], 16).ok()?;
    Some(([r, g, b], format!("#{r:02x}{g:02x}{b:02x}")))
}

fn srgb_to_linear(channel: u8) -> f64 {
    let s = f64::from(channel) / 255.0;
    if s <= 0.04045 {
        s / 12.92
    } else {
        ((s + 0.055) / 1.055).powf(2.4)
    }
}

fn luminance(rgb: Rgb) -> f64 {
    0.2126 * srgb_to_linear(rgb[0])
        + 0.7152 * srgb_to_linear(rgb[1])
        + 0.0722 * srgb_to_linear(rgb[2])
}

fn mix_rgb(a: Rgb, b: Rgb, weight_a: f64) -> Rgb {
    let w = weight_a.clamp(0.0, 1.0);
    [
        (f64::from(a[0]) * w + f64::from(b[0]) * (1.0 - w)).round() as u8,
        (f64::from(a[1]) * w + f64::from(b[1]) * (1.0 - w)).round() as u8,
        (f64::from(a[2]) * w + f64::from(b[2]) * (1.0 - w)).round() as u8,
    ]
}

fn normalize_preference(pref: AppIconPreference) -> Result<AppIconPreference, NativeError> {
    match pref {
        AppIconPreference::Preset { id } => Ok(AppIconPreference::Preset { id }),
        AppIconPreference::Custom { bg, fg } => {
            let (_, bg_hex) = parse_hex_rgb(&bg).ok_or(NativeError::LocalSettings)?;
            let (_, fg_hex) = parse_hex_rgb(&fg).ok_or(NativeError::LocalSettings)?;
            Ok(AppIconPreference::Custom {
                bg: bg_hex,
                fg: fg_hex,
            })
        }
    }
}

fn palette_for(pref: &AppIconPreference) -> IconPalette {
    match pref {
        AppIconPreference::Preset { id } => preset_palette(*id),
        AppIconPreference::Custom { bg, fg } => {
            let bg_rgb = parse_hex_rgb(bg)
                .map(|(rgb, _)| rgb)
                .unwrap_or([0xd0, 0xf7, 0x89]);
            let fg_rgb = parse_hex_rgb(fg)
                .map(|(rgb, _)| rgb)
                .unwrap_or([0x17, 0x21, 0x12]);
            let lum = luminance(bg_rgb);
            let border = if lum < 0.04 || lum > 0.72 {
                Some(mix_rgb(bg_rgb, fg_rgb, 0.55))
            } else {
                None
            };
            IconPalette {
                bg: bg_rgb,
                border,
                fg: fg_rgb,
            }
        }
    }
}

fn rounded_rect_sdf(x: f64, y: f64, inset: f64) -> f64 {
    let min = inset;
    let max = VIEWBOX - inset;
    let radius = (CORNER_RADIUS - inset).max(0.0);
    let half = (max - min) * 0.5;
    let center = VIEWBOX * 0.5;
    let qx = (x - center).abs() - (half - radius);
    let qy = (y - center).abs() - (half - radius);
    let outside = (qx.max(0.0).powi(2) + qy.max(0.0).powi(2)).sqrt();
    let inside = qx.max(qy).min(0.0);
    outside + inside - radius
}

fn inside_rounded_rect(x: f64, y: f64, inset: f64) -> bool {
    rounded_rect_sdf(x, y, inset) <= 0.0
}

fn inside_pixel_x(x: f64, y: f64) -> bool {
    let u = x - GLYPH_OFFSET;
    let v = y - GLYPH_OFFSET;
    if u < 0.0 || v < 0.0 || u > GLYPH_SIZE || v > GLYPH_SIZE {
        return false;
    }
    let mu = GLYPH_SIZE - u;
    (0..5).any(|k| {
        let lo = f64::from(k) * GLYPH_STEP;
        let hi = lo + GLYPH_BLOCK;
        (u >= lo && u <= hi && v >= lo && v <= hi) || (mu >= lo && mu <= hi && v >= lo && v <= hi)
    })
}

pub(crate) fn render_icon(pref: &AppIconPreference, size: u32) -> Image<'static> {
    let colors = palette_for(pref);
    let mut rgba = vec![0u8; (size * size * 4) as usize];
    let scale = VIEWBOX / f64::from(size);
    let sample_count = f64::from(SAMPLES * SAMPLES);

    for py in 0..size {
        for px in 0..size {
            let mut r_sum = 0.0;
            let mut g_sum = 0.0;
            let mut b_sum = 0.0;
            let mut a_sum = 0.0;

            for sy in 0..SAMPLES {
                let y = (f64::from(py) + (f64::from(sy) + 0.5) / f64::from(SAMPLES)) * scale;
                for sx in 0..SAMPLES {
                    let x = (f64::from(px) + (f64::from(sx) + 0.5) / f64::from(SAMPLES)) * scale;
                    if !inside_rounded_rect(x, y, 0.0) {
                        continue;
                    }
                    let color = if inside_pixel_x(x, y) {
                        colors.fg
                    } else if let Some(border) = colors.border {
                        if inside_rounded_rect(x, y, BORDER_WIDTH) {
                            colors.bg
                        } else {
                            border
                        }
                    } else {
                        colors.bg
                    };
                    r_sum += f64::from(color[0]);
                    g_sum += f64::from(color[1]);
                    b_sum += f64::from(color[2]);
                    a_sum += 1.0;
                }
            }

            if a_sum > 0.0 {
                let index = ((py * size + px) * 4) as usize;
                rgba[index] = (r_sum / a_sum).round() as u8;
                rgba[index + 1] = (g_sum / a_sum).round() as u8;
                rgba[index + 2] = (b_sum / a_sum).round() as u8;
                rgba[index + 3] = ((a_sum / sample_count) * 255.0).round() as u8;
            }
        }
    }

    Image::new_owned(rgba, size, size)
}

pub(crate) fn render_speaking_icon(size: u32) -> Image<'static> {
    let mut rgba = vec![0u8; (size * size * 4) as usize];
    let scale = VIEWBOX / f64::from(size);
    let sample_count = f64::from(SAMPLES * SAMPLES);
    let center = VIEWBOX * 0.5;
    let max_dist = center - SPEAKING_INSET;

    for py in 0..size {
        for px in 0..size {
            let mut r_premul = 0.0;
            let mut g_premul = 0.0;
            let mut b_premul = 0.0;
            let mut a_sum = 0.0;

            for sy in 0..SAMPLES {
                let y = (f64::from(py) + (f64::from(sy) + 0.5) / f64::from(SAMPLES)) * scale;
                for sx in 0..SAMPLES {
                    let x = (f64::from(px) + (f64::from(sx) + 0.5) / f64::from(SAMPLES)) * scale;
                    let dist = rounded_rect_sdf(x, y, SPEAKING_INSET);
                    let (color, alpha) = if dist > 0.0 {
                        if dist >= SPEAKING_INSET {
                            continue;
                        }
                        let t = 1.0 - (dist / SPEAKING_INSET).clamp(0.0, 1.0);
                        ([0x4a, 0xde, 0x80], t * t * 0.85)
                    } else if inside_pixel_x(x, y) {
                        ([0xff, 0xff, 0xff], 1.0)
                    } else if dist > -SPEAKING_RIM {
                        let rim_t = (-dist / SPEAKING_RIM).clamp(0.0, 1.0);
                        (
                            mix_rgb([0xa7, 0xf3, 0xd0], [0x22, 0xc5, 0x5e], 1.0 - rim_t),
                            1.0,
                        )
                    } else {
                        let radial = (((x - center).powi(2) + (y - center).powi(2)).sqrt()
                            / max_dist)
                            .clamp(0.0, 1.0);
                        (
                            mix_rgb([0x4a, 0xde, 0x80], [0x16, 0xa3, 0x4a], 1.0 - radial),
                            1.0,
                        )
                    };
                    r_premul += f64::from(color[0]) * alpha;
                    g_premul += f64::from(color[1]) * alpha;
                    b_premul += f64::from(color[2]) * alpha;
                    a_sum += alpha;
                }
            }

            if a_sum > 0.0 {
                let index = ((py * size + px) * 4) as usize;
                rgba[index] = (r_premul / a_sum).round().clamp(0.0, 255.0) as u8;
                rgba[index + 1] = (g_premul / a_sum).round().clamp(0.0, 255.0) as u8;
                rgba[index + 2] = (b_premul / a_sum).round().clamp(0.0, 255.0) as u8;
                rgba[index + 3] = ((a_sum / sample_count) * 255.0).round().clamp(0.0, 255.0) as u8;
            }
        }
    }

    Image::new_owned(rgba, size, size)
}

pub(crate) fn speaking_image() -> Image<'static> {
    render_speaking_icon(ICON_SIZE)
}

pub(crate) fn current_image(app: &AppHandle) -> Image<'static> {
    let pref = app
        .try_state::<AppIconState>()
        .and_then(|state| state.current.lock().ok().map(|icon| icon.clone()))
        .unwrap_or_default();
    render_icon(&pref, ICON_SIZE)
}

pub(crate) struct AppIconState {
    path: PathBuf,
    current: Mutex<AppIconPreference>,
    #[cfg(windows)]
    shortcut_refresh: Mutex<()>,
}

pub(crate) fn load(path: &std::path::Path) -> AppIconPreference {
    let Ok(bytes) = fs::read(path) else {
        return AppIconPreference::default();
    };
    if let Ok(pref) = serde_json::from_slice::<AppIconPreference>(&bytes)
        && let Ok(normalized) = normalize_preference(pref)
    {
        return normalized;
    }
    if let Ok(id) = serde_json::from_slice::<AppIconId>(&bytes) {
        return AppIconPreference::Preset { id };
    }
    AppIconPreference::default()
}

pub(crate) fn setup(app: &App, path: PathBuf) -> AppIconPreference {
    let initial = load(&path);
    app.manage(AppIconState {
        path,
        current: Mutex::new(initial.clone()),
        #[cfg(windows)]
        shortcut_refresh: Mutex::new(()),
    });
    if let Some(window) = app.get_window(SHELL) {
        let _ = window.set_icon(render_icon(&initial, ICON_SIZE));
    }
    initial
}

pub(crate) fn apply_to_app(app: &AppHandle, pref: &AppIconPreference) -> Result<(), NativeError> {
    let image = render_icon(pref, ICON_SIZE);
    if let Some(window) = app.get_window(SHELL) {
        window
            .set_icon(image.clone())
            .map_err(|_| NativeError::Window)?;
    }
    if !background::is_tray_speaking(app)
        && let Some(tray) = app.tray_by_id(background::TRAY)
    {
        let _ = tray.set_icon(Some(image));
    }
    Ok(())
}

pub(crate) fn initial_image(pref: &AppIconPreference) -> Image<'static> {
    render_icon(pref, ICON_SIZE)
}

#[tauri::command]
pub(crate) fn get_app_icon(state: State<'_, AppIconState>) -> AppIconPreference {
    state
        .current
        .lock()
        .map(|icon| icon.clone())
        .unwrap_or_default()
}

#[tauri::command]
pub(crate) fn set_app_icon(
    icon: AppIconPreference,
    app: AppHandle,
    state: State<'_, AppIconState>,
) -> Result<AppIconPreference, NativeError> {
    let normalized = normalize_preference(icon)?;
    let mut current = state
        .current
        .lock()
        .map_err(|_| NativeError::LocalSettings)?;
    profile::save_json(&state.path, &normalized)?;
    apply_to_app(&app, &normalized)?;
    *current = normalized.clone();
    Ok(normalized)
}

#[cfg(windows)]
#[tauri::command]
pub(crate) async fn refresh_app_icon_shortcuts(
    app: AppHandle,
) -> Result<protocol::native::AppIconShortcutRefresh, NativeError> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppIconState>();
        let _refresh = state
            .shortcut_refresh
            .lock()
            .map_err(|_| NativeError::LocalSettings)?;
        let preference = state
            .current
            .lock()
            .map_err(|_| NativeError::LocalSettings)?
            .clone();
        apply_to_app(&app, &preference)?;
        shortcuts::refresh(
            &preference,
            &state.path.with_file_name("app-shortcut-icons"),
        )
        .map_err(|_| NativeError::LocalSettings)
    })
    .await
    .map_err(|_| NativeError::LocalSettings)?
}

#[cfg(test)]
mod tests {
    use super::*;

    const ALL_ICONS: [AppIconId; 8] = [
        AppIconId::Forest,
        AppIconId::Contrast,
        AppIconId::Oled,
        AppIconId::Graphite,
        AppIconId::Midnight,
        AppIconId::Amber,
        AppIconId::LightForest,
        AppIconId::LightContrast,
    ];

    fn pixel(image: &Image<'static>, x: u32, y: u32) -> [u8; 4] {
        let idx = ((y * image.width() + x) * 4) as usize;
        let data = image.rgba();
        [data[idx], data[idx + 1], data[idx + 2], data[idx + 3]]
    }

    #[test]
    fn renders_all_prepared_icons_with_transparent_corners_and_expected_colors() {
        for id in ALL_ICONS {
            let expected = preset_palette(id);
            let image = render_icon(&AppIconPreference::Preset { id }, ICON_SIZE);
            assert_eq!(image.width(), ICON_SIZE);
            assert_eq!(image.height(), ICON_SIZE);
            assert_eq!(image.rgba().len(), (ICON_SIZE * ICON_SIZE * 4) as usize);

            // Corners outside rounded square are transparent.
            assert_eq!(pixel(&image, 0, 0)[3], 0);
            assert_eq!(pixel(&image, ICON_SIZE - 1, 0)[3], 0);
            assert_eq!(pixel(&image, 0, ICON_SIZE - 1)[3], 0);
            assert_eq!(pixel(&image, ICON_SIZE - 1, ICON_SIZE - 1)[3], 0);

            // Center pixel sits on the diagonal X glyph.
            assert_eq!(
                pixel(&image, 32, 32),
                [expected.fg[0], expected.fg[1], expected.fg[2], 255]
            );
            // Upper middle field sits on the icon background.
            assert_eq!(
                pixel(&image, 32, 12),
                [expected.bg[0], expected.bg[1], expected.bg[2], 255]
            );
        }
    }

    #[test]
    fn renders_custom_color_icon_and_validates_hex_strings() {
        let custom = normalize_preference(AppIconPreference::Custom {
            bg: "#1E40AF".to_owned(),
            fg: "#FFFFFF".to_owned(),
        })
        .unwrap();
        assert_eq!(
            custom,
            AppIconPreference::Custom {
                bg: "#1e40af".to_owned(),
                fg: "#ffffff".to_owned(),
            }
        );

        let image = render_icon(&custom, ICON_SIZE);
        assert_eq!(pixel(&image, 32, 32), [0xff, 0xff, 0xff, 255]);
        assert_eq!(pixel(&image, 32, 12), [0x1e, 0x40, 0xaf, 255]);

        assert!(
            normalize_preference(AppIconPreference::Custom {
                bg: "not-a-color".to_owned(),
                fg: "#ffffff".to_owned(),
            })
            .is_err()
        );
    }

    #[test]
    fn persists_custom_preference_migrates_legacy_id_and_falls_back() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("app-icon.json");
        assert_eq!(load(&path), AppIconPreference::default());

        // Legacy bare AppIconId string loads cleanly as Preset.
        profile::save_json(&path, &AppIconId::Midnight).unwrap();
        assert_eq!(
            load(&path),
            AppIconPreference::Preset {
                id: AppIconId::Midnight
            }
        );

        let custom = AppIconPreference::Custom {
            bg: "#2dd4bf".to_owned(),
            fg: "#111611".to_owned(),
        };
        profile::save_json(&path, &custom).unwrap();
        assert_eq!(load(&path), custom);

        fs::write(&path, b"\"nonexistent\"").unwrap();
        assert_eq!(load(&path), AppIconPreference::default());
    }

    #[test]
    fn renders_speaking_icon_with_glow_halo_and_white_glyph() {
        let image = render_speaking_icon(ICON_SIZE);
        assert_eq!(image.width(), ICON_SIZE);
        assert_eq!(image.height(), ICON_SIZE);
        assert_eq!(image.rgba().len(), (ICON_SIZE * ICON_SIZE * 4) as usize);

        // Far corners outside the glow halo remain transparent.
        assert_eq!(pixel(&image, 0, 0)[3], 0);
        assert_eq!(pixel(&image, ICON_SIZE - 1, ICON_SIZE - 1)[3], 0);

        // Outer edge centered horizontally sits inside the translucent green glow halo.
        let halo = pixel(&image, 32, 2);
        assert!(halo[3] > 0 && halo[3] < 255);
        assert!(halo[1] > halo[0] && halo[1] > halo[2]);

        // Upper inner field is opaque vivid green.
        let bg = pixel(&image, 32, 12);
        assert_eq!(bg[3], 255);
        assert!(bg[1] > bg[0] && bg[1] > bg[2]);

        // Center pixel sits on the crisp white diagonal X glyph.
        assert_eq!(pixel(&image, 32, 32), [0xff, 0xff, 0xff, 255]);
    }
}
