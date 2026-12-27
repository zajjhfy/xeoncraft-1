import { create } from "zustand";
import { bootstrap, HttpError, logout, redeem, updateProfile } from "../api/client";
import type {
  AccountProfile, Bootstrap, DesktopBootstrap, RedeemRequest, ServerProfile, UpdateProfileRequest,
} from "../generated/protocol";
import { desktopBootstrap, forgetSession, nativeMessage, rememberSession, setDevtools } from "../native/desktop";
import type { AppUpdater } from "./app-updater";
import { avatarImageCache, clearMessageImageCache } from "./message-image-cache";
import { cacheScope } from "./local-cache";
import { clearStreamPreviewCache } from "./voice/stream-preview-cache";

type SessionState = {
  desktop: DesktopBootstrap | null;
  token: string | null;
  data: Bootstrap | null;
  busy: boolean;
  error: string;
  notice: string;
  initialize: (updater: AppUpdater) => Promise<void>;
  openServer: (updater: AppUpdater) => Promise<void>;
  expireSession: (token: string) => Promise<void>;
  signIn: (request: RedeemRequest, updater: AppUpdater) => Promise<void>;
  saveProfile: (request: UpdateProfileRequest) => Promise<AccountProfile | undefined>;
  syncUser: (user: AccountProfile) => void;
  toggleDevtools: () => Promise<void>;
  signOut: () => Promise<void>;
};

function signInMessage(error: unknown): string | undefined {
  if (error instanceof HttpError) {
    switch (error.code) {
      case "CODE_INVALID": return "Код недействителен, уже использован или просрочен.";
      case "INVALID_REQUEST": return "Проверьте код и поля профиля.";
      case "NICKNAME_TAKEN": return "Этот ник уже занят. Выберите другой.";
      case "INVALID_AVATAR": return "Сервер отклонил изображение. Выберите статичный PNG, JPEG или WebP от 128 × 128 до 8 МБ.";
      case "RATE_LIMITED": return error.retryAfter
        ? `Слишком много попыток. Повторите через ${error.retryAfter} сек.`
        : "Слишком много попыток. Повторите позже.";
    }
  }
}

export const useSession = create<SessionState>((set, get) => ({
  desktop: null,
  token: null,
  data: null,
  busy: true,
  error: "",
  notice: "",
  initialize: async (updater) => {
    set({ busy: true, error: "" });
    try {
      const desktop = await desktopBootstrap();
      const { token } = desktop;
      set({
        desktop: { ...desktop, token: null },
        token,
        notice: desktop.storage_unavailable ? "Системное хранилище сессии недоступно." : "",
      });
      if (token) await get().openServer(updater);
    } catch (failure) {
      set({ error: nativeMessage(failure) });
    } finally {
      set({ busy: false });
    }
  },
  openServer: async (updater) => {
    const { desktop, token } = get();
    if (!desktop || !token) return;
    set({ busy: true, error: "" });
    try {
      const data = await bootstrap(desktop.profile, token);
      if (get().token !== token) return;
      if (desktop.devtools_enabled && data.user.role !== "founder") {
        await setDevtools(false, token);
        return;
      }
      set({ data });
    } catch (failure) {
      if (failure instanceof HttpError && failure.status === 401) {
        await get().expireSession(token);
      } else {
        const error = await updater.recoverConnection(
          "Не удалось загрузить данные сервера. Проверьте соединение и повторите.",
        );
        set({ error });
      }
    } finally {
      set({ busy: false });
    }
  },
  expireSession: async (token) => {
    if (get().token !== token) return;
    const resetDevtools = get().desktop?.devtools_enabled;
    clearMessageImageCache();
    avatarImageCache.clear();
    clearStreamPreviewCache();
    set({ token: null, data: null, busy: true, error: "" });
    const forgotten = await forgetSession().then(() => true, () => false);
    if (resetDevtools) {
      await setDevtools(false, null);
      return;
    }
    set({
      busy: false,
      notice: forgotten
        ? "Сессия истекла или была отозвана. Войдите по новому коду."
        : "Сессия недействительна. Очистить запись в системном хранилище не удалось.",
    });
  },
  signIn: async (request, updater) => {
    const { desktop } = get();
    if (!desktop) return;
    set({ busy: true, error: "", notice: "" });
    try {
      const grant = await redeem(desktop.profile, request);
      set({ token: grant.token });
      try {
        await rememberSession(grant.token);
      } catch {
        set({ notice: "Сессия доступна в этом окне. Сохранить её для следующего запуска не удалось." });
      }
      await get().openServer(updater);
    } catch (failure) {
      let error = signInMessage(failure);
      if (error === undefined) {
        const message = failure instanceof HttpError && failure.code === "ORIGIN_FORBIDDEN"
          ? "Сервер отклонил запрос из этой сборки клиента."
          : failure instanceof HttpError && failure.code === "UNAVAILABLE"
            ? "Сервер временно не может обработать код. Повторите позже."
            : "Результат входа неизвестен. Если код уже погашен, обратитесь к администратору.";
        error = await updater.recoverConnection(message);
      }
      set({ error });
    } finally {
      set({ busy: false });
    }
  },
  saveProfile: async (request) => {
    const { desktop, token, data } = get();
    if (!desktop || !token || !data) return undefined;
    try {
      const user = await updateProfile(desktop.profile, token, request);
      if (get().token === token) set((state) => (state.data ? { data: { ...state.data, user } } : {}));
      return user;
    } catch (failure) {
      if (failure instanceof HttpError && failure.status === 401) await get().expireSession(token);
      throw failure;
    }
  },
  syncUser: (user) => {
    const { data, desktop, token } = get();
    if (!data || data.user.id !== user.id) return;
    set({ data: { ...data, user } });
    if (desktop?.devtools_enabled && user.role !== "founder") {
      void setDevtools(false, token).catch(() => {
        if (token) void get().expireSession(token);
      });
    }
  },
  toggleDevtools: async () => {
    const { data, desktop, token } = get();
    if (!desktop || !token || data?.user.role !== "founder") return;
    await setDevtools(!desktop.devtools_enabled, token);
  },
  signOut: async () => {
    const { desktop, token } = get();
    if (!desktop || !token) return;
    clearMessageImageCache();
    avatarImageCache.clear();
    clearStreamPreviewCache();
    set({ token: null, data: null, busy: true, error: "", notice: "" });
    const confirmed = await logout(desktop.profile, token).then(
      () => true,
      (error: unknown) => error instanceof HttpError && error.status === 401,
    );
    const forgotten = await forgetSession().then(() => true, () => false);
    if (desktop.devtools_enabled) {
      await setDevtools(false, null);
      return;
    }
    set({
      busy: false,
      notice: [
        confirmed ? "" : "Вы вышли на этом устройстве. Серверный отзыв сессии не подтверждён.",
        forgotten ? "" : "Не удалось очистить запись сессии в системном хранилище.",
      ].filter(Boolean).join(" "),
    });
  },
}));

export function getSessionCacheScope(profile: ServerProfile, token: string) {
  const { desktop, data, token: current } = useSession.getState();
  if (current === token && desktop?.profile.origin === profile.origin
    && desktop.profile.server_id === profile.server_id && data) {
    return cacheScope(profile, data.user.id);
  }
}
