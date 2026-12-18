import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { TOGGLE_DEAFEN_EVENT, TOGGLE_MICROPHONE_EVENT } from "../generated/protocol";
import type {
  BackgroundInfo, DesktopBootstrap, NativeError, ProbeResult, SetupInfo, TrayMicrophone, VoiceShortcuts,
} from "../generated/protocol";

export const setupInfo = () => invoke<SetupInfo>("setup_info");
export const probeServer = (url: string) => invoke<ProbeResult>("probe_server", { url });
export const activateServer = (url: string) => invoke<void>("activate_server", { url });
export const cancelSwitch = () => invoke<void>("cancel_switch");
export const desktopBootstrap = () => invoke<DesktopBootstrap>("desktop_bootstrap");
export const rememberSession = (token: string) => invoke<void>("remember_session", { token });
export const forgetSession = () => invoke<void>("forget_session");
export const switchServer = () => invoke<void>("switch_server");
export const backgroundInfo = () => invoke<BackgroundInfo>("background_info");
export const setVoiceShortcuts = (shortcuts: VoiceShortcuts) =>
  invoke<VoiceShortcuts>("set_voice_shortcuts", { shortcuts });
export const systemIdle = () => invoke<boolean | null>("system_idle");
export const hideToTray = () => invoke<void>("hide_to_tray");
export const setTrayMicrophone = (state: TrayMicrophone) => invoke<void>("set_tray_microphone", { state });
export const notifyChatMessage = (channel: string, mention: boolean) => invoke<void>("notify_chat_message", { channel, mention });
export const onToggleMicrophone = (toggle: () => void) =>
  listen<null>(TOGGLE_MICROPHONE_EVENT, toggle, { target: { kind: "Webview", label: "main" } });
export const onToggleDeafen = (toggle: () => void) =>
  listen<null>(TOGGLE_DEAFEN_EVENT, toggle, { target: { kind: "Webview", label: "main" } });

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
};

export function nativeMessage(error: unknown): string {
  return typeof error === "string" && Object.hasOwn(messages, error)
    ? messages[error as NativeError]
    : "Локальная операция завершилась ошибкой.";
}
