use crate::{background, desktop::SHELL, profile};
use protocol::native::{AppIconId, NativeError};
use std::{fs, path::PathBuf, sync::Mutex};
use tauri::{App, AppHandle, Manager, State, image::Image};

const ICON_SIZE: u32 = 64;
const VIEWBOX: f64 = 38.0;
const CORNER_RADIUS: f64 = 10.0;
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

fn palette(icon: AppIconId) -> IconPalette {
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

fn inside_rounded_rect(x: f64, y: f64, inset: f64) -> bool {
    let min = inset;
    let max = VIEWBOX - inset;
    if x < min || y < min || x > max || y > max {
        return false;
    }
    let radius = (CORNER_RADIUS - inset).max(0.0);
    let inner_min = min + radius;
    let inner_max = max - radius;
    let dx = if x < inner_min {
        inner_min - x
    } else if x > inner_max {
        x - inner_max
    } else {
        0.0
    };
    let dy = if y < inner_min {
        inner_min - y
    } else if y > inner_max {
        y - inner_max
    } else {
        0.0
    };
    dx * dx + dy * dy <= radius * radius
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

pub(crate) fn render_icon(icon: AppIconId, size: u32) -> Image<'static> {
    let colors = palette(icon);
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

pub(crate) struct AppIconState {
    path: PathBuf,
    current: Mutex<AppIconId>,
}

pub(crate) fn load(path: &std::path::Path) -> AppIconId {
    fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<AppIconId>(&bytes).ok())
        .unwrap_or_default()
}

pub(crate) fn setup(app: &App, path: PathBuf) -> AppIconId {
    let initial = load(&path);
    app.manage(AppIconState {
        path,
        current: Mutex::new(initial),
    });
    if let Some(window) = app.get_window(SHELL) {
        let _ = window.set_icon(render_icon(initial, ICON_SIZE));
    }
    initial
}

pub(crate) fn apply_to_app(app: &AppHandle, icon: AppIconId) -> Result<(), NativeError> {
    let image = render_icon(icon, ICON_SIZE);
    if let Some(window) = app.get_window(SHELL) {
        window
            .set_icon(image.clone())
            .map_err(|_| NativeError::Window)?;
    }
    if let Some(tray) = app.tray_by_id(background::TRAY) {
        let _ = tray.set_icon(Some(image));
    }
    Ok(())
}

pub(crate) fn initial_image(icon: AppIconId) -> Image<'static> {
    render_icon(icon, ICON_SIZE)
}

#[tauri::command]
pub(crate) fn get_app_icon(state: State<'_, AppIconState>) -> AppIconId {
    state.current.lock().map(|icon| *icon).unwrap_or_default()
}

#[tauri::command]
pub(crate) fn set_app_icon(
    icon: AppIconId,
    app: AppHandle,
    state: State<'_, AppIconState>,
) -> Result<(), NativeError> {
    let mut current = state
        .current
        .lock()
        .map_err(|_| NativeError::LocalSettings)?;
    profile::save_json(&state.path, &icon)?;
    apply_to_app(&app, icon)?;
    *current = icon;
    Ok(())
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
            let expected = palette(id);
            let image = render_icon(id, ICON_SIZE);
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
    fn persists_and_falls_back_on_missing_or_invalid_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("app-icon.json");
        assert_eq!(load(&path), AppIconId::Forest);

        profile::save_json(&path, &AppIconId::Midnight).unwrap();
        assert_eq!(load(&path), AppIconId::Midnight);

        fs::write(&path, b"\"nonexistent\"").unwrap();
        assert_eq!(load(&path), AppIconId::Forest);
    }
}
