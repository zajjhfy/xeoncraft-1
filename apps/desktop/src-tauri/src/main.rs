#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod app_icon;
mod background;
mod desktop;
mod idle;
mod image_download;
mod probe;
mod profile;
#[cfg(windows)]
mod screen_share;
mod updater;

fn main() {
    desktop::run();
}
