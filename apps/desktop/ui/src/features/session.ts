import { create } from "zustand";
import { bootstrap, HttpError, logout, redeem, updateProfile } from "../api/client";
import type {
  AccountProfile, Bootstrap, DesktopBootstrap, RedeemRequest, UpdateProfileRequest,
} from "../generated/protocol";
import { desktopBootstrap, forgetSession, nativeMessage, rememberSession } from "../native/desktop";
import { clearMessageImageCache } from "./message-image-cache";

type SessionState = {
  desktop: DesktopBootstrap | null;
  token: string | null;
  data: Bootstrap | null;
  busy: boolean;
  error: string;
  notice: string;
  initialize: () => Promise<void>;
  openServer: () => Promise<void>;
  expireSession: (token: string) => Promise<void>;
  signIn: (request: RedeemRequest) => Promise<void>;
  saveProfile: (request: UpdateProfileRequest) => Promise<AccountProfile | undefined>;
  syncUser: (user: AccountProfile) => void;
  signOut: () => Promise<void>;
};

function signInMessage(error: unknown): string {
  if (error instanceof HttpError) {
    switch (error.code) {
      case "CODE_INVALID": return "Код недействителен, уже использован или просрочен.";
      case "INVALID_REQUEST": return "Проверьте код и поля профиля.";
      case "NICKNAME_TAKEN": return "Этот ник уже занят. Выберите другой.";
      case "INVALID_AVATAR": return "Сервер отклонил изображение. Выберите статичный PNG, JPEG или WebP от 128 × 128 до 8 МБ.";
      case "ORIGIN_FORBIDDEN": return "Сервер отклонил запрос из этой сборки клиента.";
      case "RATE_LIMITED": return error.retryAfter
        ? `Слишком много попыток. Повторите через ${error.retryAfter} сек.`
        : "Слишком много попыток. Повторите позже.";
      case "UNAVAILABLE": return "Сервер временно не может обработать код. Повторите позже.";
    }
  }
  return "Результат входа неизвестен. Если код уже погашен, обратитесь к администратору.";
}

export const useSession = create<SessionState>((set, get) => ({
  desktop: null,
  token: null,
  data: null,
  busy: true,
  error: "",
  notice: "",
  initialize: async () => {
    set({ busy: true, error: "" });
    try {
      const desktop = await desktopBootstrap();
      const { token } = desktop;
      set({
        desktop: { ...desktop, token: null },
        token,
        notice: desktop.storage_unavailable ? "Системное хранилище сессии недоступно." : "",
      });
      if (token) await get().openServer();
    } catch (failure) {
      set({ error: nativeMessage(failure) });
    } finally {
      set({ busy: false });
    }
  },
  openServer: async () => {
    const { desktop, token } = get();
    if (!desktop || !token) return;
    set({ busy: true, error: "" });
    try {
      set({ data: await bootstrap(desktop.profile, token) });
    } catch (failure) {
      if (failure instanceof HttpError && failure.status === 401) {
        await get().expireSession(token);
      } else {
        set({ error: "Не удалось загрузить список каналов. Проверьте соединение и повторите." });
      }
    } finally {
      set({ busy: false });
    }
  },
  expireSession: async (token) => {
    if (get().token !== token) return;
    clearMessageImageCache();
    set({ token: null, data: null, busy: true, error: "" });
    const forgotten = await forgetSession().then(() => true, () => false);
    set({
      busy: false,
      notice: forgotten
        ? "Сессия истекла или была отозвана. Войдите по новому коду."
        : "Сессия недействительна. Очистить запись в системном хранилище не удалось.",
    });
  },
  signIn: async (request) => {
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
      await get().openServer();
    } catch (failure) {
      set({ error: signInMessage(failure) });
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
    set((state) => (state.data && state.data.user.id === user.id ? { data: { ...state.data, user } } : {}));
  },
  signOut: async () => {
    const { desktop, token } = get();
    if (!desktop || !token) return;
    clearMessageImageCache();
    set({ token: null, data: null, busy: true, error: "", notice: "" });
    const confirmed = await logout(desktop.profile, token).then(
      () => true,
      (error: unknown) => error instanceof HttpError && error.status === 401,
    );
    const forgotten = await forgetSession().then(() => true, () => false);
    set({
      busy: false,
      notice: [
        confirmed ? "" : "Вы вышли на этом устройстве. Серверный отзыв сессии не подтверждён.",
        forgotten ? "" : "Не удалось очистить запись сессии в системном хранилище.",
      ].filter(Boolean).join(" "),
    });
  },
}));
