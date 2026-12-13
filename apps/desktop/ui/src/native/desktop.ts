import { invoke } from "@tauri-apps/api/core";
import type { DesktopBootstrap, NativeError, ProbeResult, SetupInfo } from "../generated/protocol";

export const setupInfo = () => invoke<SetupInfo>("setup_info");
export const probeServer = (url: string) => invoke<ProbeResult>("probe_server", { url });
export const activateServer = (url: string) => invoke<void>("activate_server", { url });
export const desktopBootstrap = () => invoke<DesktopBootstrap>("desktop_bootstrap");
export const rememberSession = (token: string) => invoke<void>("remember_session", { token });
export const forgetSession = () => invoke<void>("forget_session");
export const switchServer = () => invoke<void>("switch_server");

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
};

export function nativeMessage(error: unknown): string {
  return typeof error === "string" && Object.hasOwn(messages, error)
    ? messages[error as NativeError]
    : "Локальная операция завершилась ошибкой.";
}
