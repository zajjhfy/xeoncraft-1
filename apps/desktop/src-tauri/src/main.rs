#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod app_icon;
mod background;
mod desktop;
mod file_save;
mod idle;
mod probe;
mod profile;
#[cfg(windows)]
mod screen_share;
mod updater;

fn main() {
    desktop::run();
}
