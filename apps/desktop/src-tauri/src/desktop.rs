use crate::{
    background, probe,
    profile::{self, SavedProfile},
    updater::{self, UpdaterState},
    window_placement,
};
use protocol::native::{DesktopBootstrap, NativeError, ProbeResult, ServerProfile, SetupInfo};
use std::{
    path::PathBuf,
    sync::{Mutex, MutexGuard},
};
use tauri::{
    AppHandle, LogicalPosition, Manager, State, WebviewUrl,
    http::{HeaderValue, StatusCode, header},
    webview::{NewWindowResponse, PermissionKind, PermissionResponse, WebviewBuilder},
    window::WindowBuilder,
};

pub(crate) const SETUP: &str = "setup";
pub(crate) const MAIN: &str = "main";
pub(crate) const SHELL: &str = "xeoncraft";
const MAIN_SERVER: &str = "https://xeoncraft.tech";
const TEST_SERVER: &str = "https://desktop-a4jgq5a.tailaf8c08.ts.net";

struct Runtime {
    path: PathBuf,
    prefilled: Option<String>,
    locked: bool,
    state: Mutex<ProfileState>,
}

struct ProfileState {
    saved: Option<SavedProfile>,
    pending: Option<ServerProfile>,
    startup_error: Option<NativeError>,
    returning: bool,
    devtools_enabled: bool,
    resumed_session: Option<ResumedSession>,
}

struct ResumedSession {
    token: Option<String>,
}

impl Runtime {
    fn state(&self) -> Result<MutexGuard<'_, ProfileState>, NativeError> {
        self.state.lock().map_err(|_| NativeError::LocalSettings)
    }

    fn allowed(&self, origin: &str) -> bool {
        !self.locked || self.prefilled.as_deref() == Some(origin)
    }
}

#[cfg(windows)]
pub(crate) fn stop_screen_share_all(app: &AppHandle) {
    if let Some(sharing) = app.try_state::<crate::screen_share::Sharing>() {
        sharing.stop_all();
    }
}

#[cfg(windows)]
#[tauri::command]
async fn start_screen_share(
    id: String,
    token: String,
    webview: tauri::Webview,
    runtime: State<'_, Runtime>,
    sharing: State<'_, crate::screen_share::Sharing>,
) -> Result<(), &'static str> {
    let origin = runtime
        .state()
        .ok()
        .and_then(|state| {
            state
                .saved
                .as_ref()
                .map(|settings| settings.server.origin.clone())
        })
        .ok_or("Сервер для демонстрации недоступен.")?;
    sharing.start(id, origin, token, webview).await
}

#[tauri::command]
fn setup_info(runtime: State<'_, Runtime>) -> Result<SetupInfo, NativeError> {
    let state = runtime.state()?;
    let saved = state
        .saved
        .as_ref()
        .map(|settings| settings.server.origin.clone());
    Ok(SetupInfo {
        origin: saved
            .filter(|origin| runtime.allowed(origin))
            .or_else(|| runtime.prefilled.clone()),
        main_origin: MAIN_SERVER.to_owned(),
        test_origin: TEST_SERVER.to_owned(),
        locked: runtime.locked,
        startup_error: state.startup_error,
        can_return: state.returning,
    })
}

#[tauri::command]
async fn probe_server(
    url: String,
    runtime: State<'_, Runtime>,
) -> Result<ProbeResult, NativeError> {
    let origin = probe::canonical_origin(&url)?;
    if !runtime.allowed(&origin) {
        return Err(NativeError::ProfileLocked);
    }
    runtime.state()?.pending = None;
    let result = probe::server(origin).await?;
    runtime.state()?.pending = Some(ServerProfile {
        origin: result.origin.clone(),
        server_id: result.info.server_id,
    });
    Ok(result)
}

#[tauri::command]
async fn activate_server(
    url: String,
    app: AppHandle,
    runtime: State<'_, Runtime>,
) -> Result<(), NativeError> {
    let origin = probe::canonical_origin(&url)?;
    if !runtime.allowed(&origin) {
        return Err(NativeError::ProfileLocked);
    }
    let settings = {
        let mut state = runtime.state()?;
        let server = state
            .pending
            .take()
            .filter(|server| server.origin == origin)
            .ok_or(NativeError::ConfirmationRequired)?;
        let restore_session = state
            .saved
            .as_ref()
            .is_some_and(|saved| saved.server == server && saved.restore_session);
        let settings = SavedProfile {
            server,
            restore_session,
        };
        profile::save(&runtime.path, &settings)?;
        if let Some(previous) = &state.saved
            && previous.server != settings.server
        {
            let _ = profile::forget(&previous.server);
        }
        state.saved = Some(settings.clone());
        state.startup_error = None;
        settings
    };
    transition(&app, MAIN, Some(&settings.server.origin), Some(SETUP))?;
    runtime.state()?.returning = false;
    Ok(())
}

#[tauri::command]
async fn cancel_switch(app: AppHandle, runtime: State<'_, Runtime>) -> Result<(), NativeError> {
    let server = {
        let state = runtime.state()?;
        state
            .saved
            .as_ref()
            .filter(|_| state.returning)
            .map(|saved| saved.server.clone())
            .ok_or(NativeError::ConfirmationRequired)?
    };
    let result = probe::server(server.origin.clone()).await?;
    if result.info.server_id != server.server_id {
        return Err(NativeError::ServerChanged);
    }
    transition(&app, MAIN, Some(&server.origin), Some(SETUP))?;
    let mut state = runtime.state()?;
    state.pending = None;
    state.returning = false;
    Ok(())
}

#[tauri::command]
async fn desktop_bootstrap(runtime: State<'_, Runtime>) -> Result<DesktopBootstrap, NativeError> {
    let mut state = runtime.state()?;
    let saved = state
        .saved
        .clone()
        .ok_or(NativeError::ConfirmationRequired)?;
    let restored_view = state.resumed_session.is_some();
    let (token, storage_unavailable) = if let Some(session) = state.resumed_session.take() {
        (session.token, false)
    } else if saved.restore_session {
        match profile::session(&saved.server) {
            Ok(token) => (token, false),
            Err(_) => (None, true),
        }
    } else {
        (None, false)
    };
    if !restored_view && saved.restore_session && token.is_none() {
        let cleared = SavedProfile {
            server: saved.server.clone(),
            restore_session: false,
        };
        profile::save(&runtime.path, &cleared)?;
        state.saved = Some(cleared);
    }
    Ok(DesktopBootstrap {
        profile: saved.server,
        token,
        storage_unavailable,
        can_change_server: !runtime.locked,
        devtools_enabled: state.devtools_enabled,
    })
}

// WebView2 has no API to close an open inspector. Replace its inspected target
// so disabling DevTools also detaches any inspector that is already open.
#[tauri::command]
async fn set_devtools(
    enabled: bool,
    token: Option<String>,
    webview: tauri::Webview,
) -> Result<(), NativeError> {
    if webview.label() != MAIN {
        return Err(NativeError::Window);
    }
    let app = webview.app_handle().clone();
    let (send, receive) = tokio::sync::oneshot::channel();
    let handle = app.clone();
    app.run_on_main_thread(move || {
        let result = replace_inspected_view(&handle, &webview, enabled, token);
        let _ = send.send(result);
    })
    .map_err(|_| NativeError::Window)?;
    receive.await.map_err(|_| NativeError::Window)?
}

fn replace_inspected_view(
    app: &AppHandle,
    webview: &tauri::Webview,
    enabled: bool,
    token: Option<String>,
) -> Result<(), NativeError> {
    let runtime = app.state::<Runtime>();
    let mut state = runtime.state()?;
    if state.devtools_enabled == enabled {
        return Ok(());
    }
    let origin = state
        .saved
        .as_ref()
        .ok_or(NativeError::ConfirmationRequired)?
        .server
        .origin
        .clone();
    webview.close().map_err(|_| NativeError::Window)?;
    background::clear_tray_voice(app);
    crate::notifications::dismiss_all(app);
    #[cfg(windows)]
    stop_screen_share_all(app);
    state.devtools_enabled = enabled;
    state.resumed_session = Some(ResumedSession { token });
    drop(state);

    if let Err(error) = transition(app, MAIN, Some(&origin), None) {
        // A failed native replacement may leave no client UI to report the error.
        // Restart with the saved profile and DevTools disabled.
        eprintln!("Failed to replace the inspected webview: {error:?}");
        app.request_restart();
    }
    Ok(())
}

#[tauri::command]
fn open_devtools(webview: tauri::Webview, runtime: State<'_, Runtime>) -> Result<(), NativeError> {
    if webview.label() != MAIN || !runtime.state()?.devtools_enabled {
        return Err(NativeError::Window);
    }
    webview.open_devtools();
    Ok(())
}

#[tauri::command]
async fn remember_session(token: String, runtime: State<'_, Runtime>) -> Result<(), NativeError> {
    let mut state = runtime.state()?;
    let mut saved = state
        .saved
        .clone()
        .ok_or(NativeError::ConfirmationRequired)?;
    profile::remember(&saved.server, &token)?;
    saved.restore_session = true;
    if let Err(error) = profile::save(&runtime.path, &saved) {
        let _ = profile::forget(&saved.server);
        return Err(error);
    }
    state.saved = Some(saved);
    Ok(())
}

#[tauri::command]
async fn forget_session(runtime: State<'_, Runtime>) -> Result<(), NativeError> {
    let mut state = runtime.state()?;
    let mut saved = state
        .saved
        .clone()
        .ok_or(NativeError::ConfirmationRequired)?;
    saved.restore_session = false;
    let result = profile::save(&runtime.path, &saved);
    let deleted = profile::forget(&saved.server);
    if result.is_ok() || deleted.is_ok() {
        state.saved = Some(saved);
    }
    match (result, deleted) {
        (Ok(()), deletion) => deletion,
        (save, deletion) => save.or(deletion),
    }
}

#[tauri::command]
async fn switch_server(app: AppHandle, runtime: State<'_, Runtime>) -> Result<(), NativeError> {
    if runtime.locked {
        return Err(NativeError::ProfileLocked);
    }
    {
        let mut state = runtime.state()?;
        if state
            .saved
            .as_ref()
            .is_some_and(|saved| saved.restore_session)
        {
            return Err(NativeError::SessionActive);
        }
        state.pending = None;
        state.returning = true;
    }
    if let Err(error) = transition(&app, SETUP, None, Some(MAIN)) {
        runtime.state()?.returning = false;
        return Err(error);
    }
    Ok(())
}

fn chat_link_url(url: &str) -> Result<url::Url, NativeError> {
    let url = url::Url::parse(url).map_err(|_| NativeError::InvalidUrl)?;
    if matches!(url.scheme(), "http" | "https")
        && url.has_host()
        && url.username().is_empty()
        && url.password().is_none()
    {
        Ok(url)
    } else {
        Err(NativeError::InvalidUrl)
    }
}

#[tauri::command]
async fn open_chat_link(url: String) -> Result<(), NativeError> {
    let url = chat_link_url(&url)?;
    tauri_plugin_opener::open_url(url.as_str(), None::<&str>).map_err(|_| NativeError::Window)
}

fn local_app_url(url: &url::Url) -> bool {
    matches!(
        (url.scheme(), url.host_str()),
        ("tauri", Some("localhost")) | ("https", Some("tauri.localhost"))
    ) && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
}

fn extend_csp(policy: &str, origin: &str) -> Option<String> {
    let authority = origin.strip_prefix("https://")?;
    let mut found = false;
    let directives = policy
        .split(';')
        .map(|directive| {
            let directive = directive.trim();
            if directive.split_ascii_whitespace().next() != Some("connect-src") {
                return directive.to_owned();
            }
            found = true;
            format!("{directive} {origin} wss://{authority}")
        })
        .collect::<Vec<_>>();
    found.then(|| directives.join("; "))
}

fn media_permission(main: bool, kind: PermissionKind) -> PermissionResponse {
    match kind {
        PermissionKind::Microphone | PermissionKind::DisplayCapture
            if main && cfg!(target_os = "linux") =>
        {
            PermissionResponse::Allow
        }
        PermissionKind::Microphone | PermissionKind::DisplayCapture if main => {
            PermissionResponse::Default
        }
        PermissionKind::Microphone | PermissionKind::Camera | PermissionKind::DisplayCapture => {
            PermissionResponse::Deny
        }
        _ => PermissionResponse::Default,
    }
}

fn transition(
    app: &AppHandle,
    label: &str,
    origin: Option<&str>,
    previous: Option<&str>,
) -> Result<(), NativeError> {
    let window = app.get_window(SHELL).ok_or(NativeError::Window)?;
    let main = label == MAIN && origin.is_some();
    let devtools = main && app.state::<Runtime>().state()?.devtools_enabled;
    let origin = origin.map(str::to_owned);
    let view = WebviewBuilder::new(label, WebviewUrl::App("index.html".into()))
        .auto_resize()
        .devtools(devtools)
        .use_https_scheme(true)
        .on_navigation(local_app_url)
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .on_permission_request(move |_, kind| media_permission(main, kind))
        .on_web_resource_request(move |_, response| {
            let Some(origin) = &origin else { return };
            if !response
                .headers()
                .get(header::CONTENT_TYPE)
                .is_some_and(|value| value.as_bytes().starts_with(b"text/html"))
            {
                return;
            }
            let policy = response
                .headers()
                .get(header::CONTENT_SECURITY_POLICY)
                .and_then(|value| value.to_str().ok())
                .and_then(|value| extend_csp(value, origin))
                .and_then(|value| HeaderValue::from_str(&value).ok());
            if let Some(policy) = policy {
                response
                    .headers_mut()
                    .insert(header::CONTENT_SECURITY_POLICY, policy);
            } else {
                *response.status_mut() = StatusCode::INTERNAL_SERVER_ERROR;
                response.headers_mut().insert(
                    header::CONTENT_TYPE,
                    HeaderValue::from_static("text/plain; charset=utf-8"),
                );
                *response.body_mut() = b"Unable to apply the server connection policy."
                    .as_slice()
                    .into();
            }
        });
    // Both child views share one WebView2 environment and must use identical arguments.
    #[cfg(target_os = "windows")]
    let view = {
        let flags = concat!(
            "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection ",
            "--autoplay-policy=no-user-gesture-required --no-proxy-server ",
            "--disable-background-timer-throttling ",
            "--disable-direct-composition-video-overlays ",
            "--force-color-profile=srgb",
        );
        view.additional_browser_args(flags)
    };
    #[cfg(target_os = "macos")]
    let view = if main {
        view.background_throttling(tauri::utils::config::BackgroundThrottlingPolicy::Disabled)
    } else {
        view
    };
    let size = window.inner_size().map_err(|_| NativeError::Window)?;
    let view = window
        .add_child(view, LogicalPosition::new(0.0, 0.0), size)
        .map_err(|_| NativeError::Window)?;
    if let Some(old) = previous.and_then(|label| app.get_webview(label))
        && old.close().is_err()
    {
        let _ = view.close();
        return Err(NativeError::Window);
    }
    if previous == Some(MAIN) {
        background::clear_tray_voice(app);
        crate::notifications::dismiss_all(app);
        #[cfg(windows)]
        stop_screen_share_all(app);
    }
    window.show().map_err(|_| NativeError::Window)?;
    let _ = view.set_focus();
    Ok(())
}

async fn start(app: AppHandle, saved: Option<SavedProfile>) -> Result<(), NativeError> {
    let runtime = app.state::<Runtime>();
    if let Some(saved) = saved.filter(|saved| runtime.allowed(&saved.server.origin)) {
        let error = match probe::server(saved.server.origin.clone()).await {
            Ok(result) if result.info.server_id == saved.server.server_id => {
                return transition(&app, MAIN, Some(&saved.server.origin), None);
            }
            Ok(_) => NativeError::ServerChanged,
            Err(error) => error,
        };
        runtime.state()?.startup_error = Some(error);
    }
    transition(&app, SETUP, None, None)
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            background::show_window(app);
        }))
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .on_window_event(background::window_event)
        .setup(|app| {
            let locked = option_env!("XEON_LOCK_SERVER") == Some("1");
            let prefilled = option_env!("XEON_PREFILL_SERVER")
                .map(probe::canonical_origin)
                .transpose()
                .map_err(|_| std::io::Error::other("invalid XEON_PREFILL_SERVER"))?;
            if locked && prefilled.is_none() {
                return Err(
                    std::io::Error::other("XEON_LOCK_SERVER requires XEON_PREFILL_SERVER").into(),
                );
            }
            let config_dir = app.path().app_config_dir()?;
            let path = config_dir.join("server-profile.json");
            let (saved, startup_error) = match profile::load(&path) {
                Ok(saved) => (saved, None),
                Err(error) => (None, Some(error)),
            };
            app.manage(UpdaterState::default());
            app.manage(crate::notifications::NotificationManager::new(
                app.handle().clone(),
            ));
            #[cfg(windows)]
            app.manage(crate::screen_share::Sharing::new(
                config_dir.join("screen-share-preferences.json"),
            ));
            app.manage(Runtime {
                path,
                prefilled,
                locked,
                state: Mutex::new(ProfileState {
                    saved: saved.clone(),
                    pending: None,
                    startup_error,
                    returning: false,
                    devtools_enabled: false,
                    resumed_session: None,
                }),
            });
            let window = WindowBuilder::new(app, SHELL)
                .title(app.package_info().name.as_str())
                .inner_size(980.0, 660.0)
                .min_inner_size(570.0, 490.0)
                .visible(false)
                .build()?;
            window_placement::restore(&window, config_dir.join("window-placement.json"));
            let initial_icon = crate::app_icon::setup(app, config_dir.join("app-icon.json"));
            background::setup(app, config_dir.join("close-to-tray.json"), &initial_icon);
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                if let Err(error) = start(handle.clone(), saved).await {
                    eprintln!("Failed to start the local client: {error:?}");
                    handle.exit(1);
                }
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            setup_info,
            probe_server,
            activate_server,
            cancel_switch,
            desktop_bootstrap,
            set_devtools,
            open_devtools,
            open_chat_link,
            remember_session,
            forget_session,
            switch_server,
            background::background_info,
            background::set_voice_shortcuts,
            background::set_close_to_tray,
            background::set_tray_voice,
            crate::notifications::notify_chat_message,
            crate::notifications::dismiss_notifications,
            crate::app_icon::get_app_icon,
            crate::app_icon::set_app_icon,
            #[cfg(windows)]
            crate::app_icon::refresh_app_icon_shortcuts,
            crate::idle::system_idle,
            crate::file_save::save_chat_image,
            crate::file_save::save_theme_json,
            updater::app_version,
            updater::check_update,
            updater::download_update,
            updater::install_update,
            #[cfg(windows)]
            crate::screen_share::pick_screen_share,
            #[cfg(windows)]
            start_screen_share,
            #[cfg(windows)]
            crate::screen_share::stop_screen_share,
        ])
        .build(tauri::generate_context!())
        .expect("build Xeoncraft desktop")
        .run(|app, event| match event {
            tauri::RunEvent::ExitRequested { .. } => {
                crate::notifications::dismiss_all(app);
                if let Some(window) = app.get_window(SHELL) {
                    window_placement::save(&window);
                }
            }
            tauri::RunEvent::Exit => {
                crate::notifications::shutdown(app);
                #[cfg(windows)]
                stop_screen_share_all(app);
            }
            _ => {}
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chat_links_allow_only_http_and_https_without_credentials() {
        assert!(chat_link_url("https://example.org/page").is_ok());
        assert!(chat_link_url("http://example.org/").is_ok());
        for invalid in [
            "file:///tmp/test",
            "javascript:alert(1)",
            "ftp://example.org",
            "https://user:pass@example.org",
        ] {
            assert_eq!(chat_link_url(invalid), Err(NativeError::InvalidUrl));
        }
    }

    #[test]
    fn setup_cannot_capture_and_only_the_main_window_can_request_microphone_or_display() {
        assert!(matches!(
            media_permission(true, PermissionKind::Camera),
            PermissionResponse::Deny
        ));
        for kind in [
            PermissionKind::Microphone,
            PermissionKind::Camera,
            PermissionKind::DisplayCapture,
        ] {
            assert!(matches!(
                media_permission(false, kind),
                PermissionResponse::Deny
            ));
        }
        for kind in [PermissionKind::Microphone, PermissionKind::DisplayCapture] {
            let response = media_permission(true, kind);
            if cfg!(target_os = "linux") {
                assert!(matches!(response, PermissionResponse::Allow));
            } else {
                assert!(matches!(response, PermissionResponse::Default));
            }
        }
    }

    #[test]
    fn preset_server_origins_are_canonical_https() {
        assert_eq!(probe::canonical_origin(MAIN_SERVER).unwrap(), MAIN_SERVER);
        assert_eq!(probe::canonical_origin(TEST_SERVER).unwrap(), TEST_SERVER);
    }

    #[test]
    fn caps_a_profile_to_its_specific_http_and_websocket_origin() {
        assert_eq!(
            extend_csp("default-src 'none'; script-src 'self' 'nonce-test'; connect-src ipc: https://ipc.localhost", "https://host.ts.net:8443").unwrap(),
            "default-src 'none'; script-src 'self' 'nonce-test'; connect-src ipc: https://ipc.localhost https://host.ts.net:8443 wss://host.ts.net:8443"
        );
        assert!(extend_csp("default-src 'none'", "https://host.ts.net").is_none());
    }
}
