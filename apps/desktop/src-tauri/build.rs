fn main() {
    println!("cargo:rerun-if-env-changed=XEON_PREFILL_SERVER");
    println!("cargo:rerun-if-env-changed=XEON_LOCK_SERVER");
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "setup_info",
            "probe_server",
            "activate_server",
            "cancel_switch",
            "desktop_bootstrap",
            "remember_session",
            "forget_session",
            "switch_server",
            "background_info",
            "set_voice_shortcuts",
            "hide_to_tray",
            "set_tray_microphone",
            "notify_chat_message",
            "system_idle",
            "app_version",
            "check_update",
            "download_update",
            "install_update",
        ]),
    ))
    .expect("prepare Tauri build");
}
