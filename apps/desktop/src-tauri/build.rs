fn main() {
    println!("cargo:rerun-if-env-changed=XEON_PREFILL_SERVER");
    println!("cargo:rerun-if-env-changed=XEON_LOCK_SERVER");
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "setup_info",
            "probe_server",
            "activate_server",
            "desktop_bootstrap",
            "remember_session",
            "forget_session",
            "switch_server",
        ]),
    ))
    .expect("prepare Tauri build");
}
