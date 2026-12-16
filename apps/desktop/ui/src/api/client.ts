import type {
  AccountProfile, ApiError, Bootstrap, MemberSummary, Message, MessagePage, MessagePageQuery, RedeemRequest,
  SendMessageRequest, ServerProfile, SessionGrant, UpdateProfileRequest, User, VoiceToken,
} from "../generated/protocol";

type MessageRoute = `/api/v1/channels/${string}/messages`;
type VoiceRoute = `/api/v1/channels/${string}/voice-token`;
type Route = "/api/v1/auth/redeem" | "/api/v1/auth/logout" | "/api/v1/bootstrap" | "/api/v1/profile"
  | "/api/v1/users" | `/api/v1/users/${string}` | `/api/v1/avatars/${string}` | MessageRoute | VoiceRoute;

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code?: ApiError["code"],
    readonly retryAfter?: number,
  ) {
    super(code ?? `HTTP ${status}`);
  }
}

async function request(
  profile: ServerProfile,
  route: Route,
  options: {
    token?: string;
    body?: RedeemRequest | SendMessageRequest | UpdateProfileRequest;
    method?: "GET" | "POST";
    query?: URLSearchParams;
    signal?: AbortSignal;
  } = {},
): Promise<Response> {
  const headers = new Headers({ Accept: "application/json" });
  if (options.token) headers.set("Authorization", `Bearer ${options.token}`);
  if (options.body) headers.set("Content-Type", "application/json");
  const url = new URL(route, profile.origin);
  if (options.query) url.search = options.query.toString();
  const deadline = AbortSignal.timeout(10_000);
  const response = await fetch(url, {
    method: options.method ?? "GET",
    body: options.body ? JSON.stringify(options.body) : undefined,
    headers,
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
    signal: options.signal ? AbortSignal.any([options.signal, deadline]) : deadline,
  });
  if (response.ok) return response;
  const error = (await response.json().catch(() => undefined)) as Partial<ApiError> | undefined;
  const retryAfter = Number(response.headers.get("Retry-After"));
  throw new HttpError(response.status, error?.code, retryAfter > 0 ? retryAfter : undefined);
}

export async function redeem(profile: ServerProfile, body: RedeemRequest): Promise<SessionGrant> {
  const response = await request(profile, "/api/v1/auth/redeem", { method: "POST", body });
  const value = (await response.json()) as Partial<SessionGrant> | null;
  if (
    !value || typeof value.token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(value.token)
    || typeof value.expires_at !== "string" || !Number.isFinite(Date.parse(value.expires_at))
  ) {
    throw new Error("Сервер вернул некорректную сессию.");
  }
  return { token: value.token, expires_at: value.expires_at };
}

export async function bootstrap(profile: ServerProfile, token: string): Promise<Bootstrap> {
  const response = await request(profile, "/api/v1/bootstrap", { token });
  const value = (await response.json()) as Bootstrap | null;
  if (
    !value || !isAccountProfile(value.user) || !Array.isArray(value.channels)
    || value.channels.some((channel) =>
      !channel || typeof channel.id !== "string" || typeof channel.name !== "string"
      || (channel.kind !== "text" && channel.kind !== "voice"))
  ) {
    throw new Error("Сервер вернул некорректный список каналов.");
  }
  return value;
}

export function isUser(value: unknown): value is User {
  if (!value || typeof value !== "object") return false;
  const user = value as Partial<User>;
  return typeof user.id === "string" && typeof user.display_name === "string"
    && (user.avatar_id === undefined || typeof user.avatar_id === "string");
}

export function isAccountProfile(value: unknown): value is AccountProfile {
  if (!isUser(value)) return false;
  const profile = value as Partial<AccountProfile>;
  return typeof profile.nickname === "string" && (profile.role === "admin" || profile.role === "member")
    && (profile.status === null || typeof profile.status === "string")
    && (profile.bio === null || typeof profile.bio === "string");
}

export function isMemberSummary(value: unknown): value is MemberSummary {
  return isUser(value) && (!("status" in value) || typeof value.status === "string");
}

export async function listMembers(profile: ServerProfile, token: string, signal: AbortSignal): Promise<MemberSummary[]> {
  const response = await request(profile, "/api/v1/users", { token, signal });
  const value: unknown = await response.json();
  if (!Array.isArray(value) || !value.every(isMemberSummary)) {
    throw new Error("Сервер вернул некорректный список участников.");
  }
  return value;
}

async function profileResponse(response: Response): Promise<AccountProfile> {
  const value: unknown = await response.json();
  if (!isAccountProfile(value)) throw new Error("Сервер вернул некорректный профиль.");
  return value;
}

export async function readProfile(
  profile: ServerProfile, token: string, id: string, signal: AbortSignal,
): Promise<AccountProfile> {
  return profileResponse(await request(profile, `/api/v1/users/${encodeURIComponent(id)}`, { token, signal }));
}

export async function updateProfile(
  profile: ServerProfile, token: string, body: UpdateProfileRequest,
): Promise<AccountProfile> {
  return profileResponse(await request(profile, "/api/v1/profile", { token, body, method: "POST" }));
}

export async function readAvatar(
  profile: ServerProfile, token: string, id: string, signal: AbortSignal,
): Promise<Blob> {
  const response = await request(profile, `/api/v1/avatars/${encodeURIComponent(id)}`, { token, signal });
  if (response.headers.get("Content-Type") !== "image/png") throw new Error("Некорректный формат аватара.");
  return response.blob();
}

export async function logout(profile: ServerProfile, token: string): Promise<void> {
  await request(profile, "/api/v1/auth/logout", { method: "POST", token });
}

export async function voiceToken(
  profile: ServerProfile, token: string, channelId: string, signal: AbortSignal,
): Promise<VoiceToken> {
  const response = await request(profile, `/api/v1/channels/${encodeURIComponent(channelId)}/voice-token`,
    { token, method: "POST", signal });
  const grant = (await response.json()) as Partial<VoiceToken> | null;
  if (!grant || typeof grant.token !== "string" || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(grant.token)
    || typeof grant.expires_at !== "string" || !Number.isFinite(Date.parse(grant.expires_at))) {
    throw new Error("Некорректный голосовой токен");
  }
  return { token: grant.token, expires_at: grant.expires_at };
}

function messageRoute(channelId: string): MessageRoute {
  return `/api/v1/channels/${encodeURIComponent(channelId)}/messages`;
}

function isCursor(value: unknown): value is string {
  return typeof value === "string" && /^(0|[1-9][0-9]{0,18})$/.test(value)
    && BigInt(value) <= 9223372036854775807n;
}

export function isMessage(value: unknown, channelId?: string): value is Message {
  if (!value || typeof value !== "object") return false;
  const message = value as Partial<Message>;
  return typeof message.channel_id === "string"
    && (channelId === undefined || message.channel_id === channelId) && typeof message.id === "string"
    && typeof message.client_message_id === "string" && isCursor(message.seq)
    && message.seq !== "0" && typeof message.body === "string"
    && typeof message.created_at === "string" && Number.isFinite(Date.parse(message.created_at))
    && isUser(message.author);
}

export async function readMessages(
  profile: ServerProfile, token: string, channelId: string, page: MessagePageQuery = {},
  signal?: AbortSignal,
): Promise<MessagePage> {
  const query = new URLSearchParams();
  if (page.before !== undefined) query.set("before", page.before);
  if (page.after !== undefined) query.set("after", page.after);
  if (page.until !== undefined) query.set("until", page.until);
  if (page.limit !== undefined) query.set("limit", String(page.limit));
  const response = await request(profile, messageRoute(channelId), { token, query, signal });
  const result = await response.json() as Partial<MessagePage> | null;
  if (!result || !Array.isArray(result.messages)
    || !result.messages.every((message) => isMessage(message, channelId))
    || !isCursor(result.snapshot_seq)
    || (result.next_before !== null && !isCursor(result.next_before))
    || (result.next_after !== null && !isCursor(result.next_after))) {
    throw new Error("Сервер вернул некорректную страницу сообщений.");
  }
  return {
    messages: result.messages, snapshot_seq: result.snapshot_seq,
    next_before: result.next_before, next_after: result.next_after,
  };
}

export async function sendMessage(
  profile: ServerProfile, token: string, channelId: string, body: SendMessageRequest,
  signal?: AbortSignal,
): Promise<Message> {
  const response = await request(profile, messageRoute(channelId), { token, method: "POST", body, signal });
  const message: unknown = await response.json();
  if (!isMessage(message, channelId) || message.client_message_id !== body.client_message_id
    || message.body !== body.body) {
    throw new Error("Сервер вернул некорректное подтверждение отправки.");
  }
  return message;
}
