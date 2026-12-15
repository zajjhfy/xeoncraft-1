#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod background;
mod desktop;
mod probe;
mod profile;

fn main() {
    desktop::run();
}
