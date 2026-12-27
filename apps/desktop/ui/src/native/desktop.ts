import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  CHECK_UPDATES_EVENT, LEAVE_VOICE_EVENT, OPEN_NOTIFICATION_CHANNEL_EVENT,
  SCREEN_SHARE_NOTICE_EVENT, SCREEN_SHARE_PREVIEW_EVENT, TOGGLE_DEAFEN_EVENT,
  TOGGLE_MICROPHONE_EVENT, UPDATE_PROGRESS_EVENT,
} from "../generated/protocol";
import type {
  AppIconPreference, AppIconShortcutRefresh, BackgroundInfo, ChatNotificationPayload,
  DesktopBootstrap, NativeError, NotificationChannelTarget, ProbeResult, ScreenShareNotice,
  ScreenSharePreview, ScreenShareSelectionInfo, SetupInfo, TrayVoice, UpdateCheckResult,
  UpdateProgress, VoiceShortcuts,
} from "../generated/protocol";
import { getCurrentScreenSharePickerTheme } from "../features/appearance/appearance-store";

export const setupInfo = () => invoke<SetupInfo>("setup_info");
export const probeServer = (url: string) => invoke<ProbeResult>("probe_server", { url });
export const activateServer = (url: string) => invoke<void>("activate_server", { url });
export const cancelSwitch = () => invoke<void>("cancel_switch");
export const desktopBootstrap = () => invoke<DesktopBootstrap>("desktop_bootstrap");
export const setDevtools = (enabled: boolean, token: string | null) =>
  invoke<void>("set_devtools", { enabled, token });
export const openDevtools = () => invoke<void>("open_devtools");
export const openChatLink = (url: string) => invoke<void>("open_chat_link", { url });
export const saveChatImage = async (id: string, blob: Blob) =>
  invoke<boolean>("save_chat_image", await blob.arrayBuffer(), {
    headers: { "x-image-id": id, "x-image-type": blob.type },
  });
export const saveThemeJson = (json: string) =>
  invoke<boolean>("save_theme_json", new TextEncoder().encode(json));
export const rememberSession = (token: string) => invoke<void>("remember_session", { token });
export const forgetSession = () => invoke<void>("forget_session");
export const switchServer = () => invoke<void>("switch_server");
export const backgroundInfo = () => invoke<BackgroundInfo>("background_info");
export const setVoiceShortcuts = (shortcuts: VoiceShortcuts) =>
  invoke<VoiceShortcuts>("set_voice_shortcuts", { shortcuts });
export const systemIdle = () => invoke<boolean | null>("system_idle");
export const setCloseToTray = (enabled: boolean) => invoke<void>("set_close_to_tray", { enabled });
export const setTrayVoice = (state: TrayVoice | null) => invoke<void>("set_tray_voice", { state });
export const getAppIcon = () => invoke<AppIconPreference>("get_app_icon");
export const setAppIcon = (icon: AppIconPreference) => invoke<AppIconPreference>("set_app_icon", { icon });
export const refreshAppIconShortcuts = () => invoke<AppIconShortcutRefresh>("refresh_app_icon_shortcuts");
export const supportsNativeScreenShare = () => isTauri() && /Windows/i.test(navigator.userAgent);
export const pickScreenShare = (id: string) =>
  invoke<ScreenShareSelectionInfo | null>("pick_screen_share", {
    id,
    theme: getCurrentScreenSharePickerTheme(),
  });
export const startScreenShare = (id: string, token: string) => invoke<void>("start_screen_share", { id, token });
export const stopScreenShare = (id: string) => invoke<void>("stop_screen_share", { id });
export const notifyChatMessage = (payload: ChatNotificationPayload) =>
  invoke<void>("notify_chat_message", { payload });
export const dismissNotifications = () => invoke<void>("dismiss_notifications");
export const onOpenNotificationChannel = (listener: (target: NotificationChannelTarget) => void) =>
  listen<NotificationChannelTarget>(
    OPEN_NOTIFICATION_CHANNEL_EVENT,
    (event) => listener(event.payload),
    { target: { kind: "Webview", label: "main" } },
  );
export const appVersion = () => invoke<string>("app_version");
export const checkUpdate = () => invoke<UpdateCheckResult>("check_update");
export const downloadUpdate = (version: string) => invoke<void>("download_update", { version });
export const installUpdate = (version: string) => invoke<void>("install_update", { version });
export const onToggleMicrophone = (toggle: () => void) =>
  listen<null>(TOGGLE_MICROPHONE_EVENT, toggle, { target: { kind: "Webview", label: "main" } });
export const onToggleDeafen = (toggle: () => void) =>
  listen<null>(TOGGLE_DEAFEN_EVENT, toggle, { target: { kind: "Webview", label: "main" } });
export const onLeaveVoice = (leave: () => void) =>
  listen<null>(LEAVE_VOICE_EVENT, leave, { target: { kind: "Webview", label: "main" } });
export const onCheckUpdates = (check: () => void, label: "main" | "setup") =>
  listen<null>(CHECK_UPDATES_EVENT, check, { target: { kind: "Webview", label } });
export const onUpdateProgress = (
  listener: (progress: UpdateProgress) => void,
  label: "main" | "setup" = "main",
) => listen<UpdateProgress>(
  UPDATE_PROGRESS_EVENT,
  (event) => listener(event.payload),
  { target: { kind: "Webview", label } },
);
export const onScreenShareNotice = (listener: (notice: ScreenShareNotice) => void) =>
  listen<ScreenShareNotice>(
    SCREEN_SHARE_NOTICE_EVENT,
    (event) => listener(event.payload),
    { target: { kind: "Webview", label: "main" } },
  );
export const onScreenSharePreview = (listener: (preview: ScreenSharePreview) => void) =>
  listen<ScreenSharePreview>(
    SCREEN_SHARE_PREVIEW_EVENT,
    (event) => listener(event.payload),
    { target: { kind: "Webview", label: "main" } },
  );

const messages: Record<NativeError, string> = {
  invalid_url: "Введите полный HTTPS-адрес сервера без пути и параметров.",
  unreachable: "Сервер недоступен или его сертификат не прошёл проверку.",
  invalid_response: "Адрес не вернул ожидаемый ответ Xeoncraft.",
  incompatible_version: "Версия протокола сервера не поддерживается этим клиентом.",
  server_changed: "По сохранённому адресу обнаружен другой экземпляр сервера. Проверьте адрес у администратора.",
  confirmation_required: "Проверьте адрес ещё раз.",
  profile_locked: "Адрес зафиксирован в этой сборке.",
  session_active: "Сначала завершите текущую сессию.",
  credential_store: "Системное хранилище сессии недоступно.",
  local_settings: "Не удалось прочитать или сохранить локальные настройки.",
  window: "Не удалось открыть окно приложения.",
  notification: "Не удалось показать системное уведомление.",
  update_check_failed: "Не удалось проверить наличие обновлений.",
  update_not_available: "Установлена актуальная версия клиента.",
  update_install_failed: "Не удалось скачать или установить обновление.",
  update_busy: "Обновление уже выполняется.",
};

export function nativeMessage(error: unknown): string {
  return typeof error === "string" && Object.hasOwn(messages, error)
    ? messages[error as NativeError]
    : "Локальная операция завершилась ошибкой.";
}
