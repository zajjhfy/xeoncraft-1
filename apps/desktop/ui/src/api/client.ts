import type {
  AccountProfile, AccessToken, ActivityActionRequest, ActivityState, ActivitySummary, AdminAction, AdminResult,
  AdminSnapshot, ApiError, Bootstrap, Channel, ChannelReadState, CreateActivityRequest, CreateChannelRequest,
  JoinActivityRequest, MarkChannelReadRequest,
  MemberSummary, Message, MessagePage, MessageImage, MessagePageQuery, MessageReaction, MessageReply,
  MessageSearchPage, MessageSearchQuery, RedeemRequest,
  SendMessageRequest, ServerProfile, SessionGrant, SetMessageReactionRequest, UpdateChannelRequest,
  UpdateMessageRequest, UpdateProfileRequest, User, VoiceDeafenRequest, VoiceScreenMetaRequest,
  VoiceScreenWatchingRequest, VoiceToken,
} from "../generated/protocol";
import { DEFAULT_SEARCH_LIMIT, MAX_MESSAGE_IMAGES, MAX_MESSAGE_REACTIONS, MAX_SEARCH_OFFSET } from "../generated/protocol";

export const messageImageTypes = ["image/png", "image/jpeg", "image/gif", "image/webp"];
export const screenPreviewTypes = ["image/jpeg", "image/webp"];

type ChannelRoute = `/api/v1/channels/${string}`;
type ChannelReadRoute = `/api/v1/channels/${string}/read`;
type MessageRoute = `/api/v1/channels/${string}/messages`;
type MessageItemRoute = `/api/v1/channels/${string}/messages/${string}`;
type MessagePinRoute = `/api/v1/channels/${string}/messages/${string}/pin`;
type MessageReactionRoute = `/api/v1/channels/${string}/messages/${string}/reactions`;
type ChannelPinsRoute = `/api/v1/channels/${string}/pins`;
type VoiceRoute = `/api/v1/channels/${string}/${"voice-token" | "screen-share-token" | "voice-deafen"
  | "screen-share/meta" | "screen-share/preview" | "screen-share/watching"}`
  | `/api/v1/channels/${string}/screen-share/preview/${string}`;
type ActivityRoute = "/api/v1/activities" | `/api/v1/channels/${string}/activities`
  | `/api/v1/activities/${string}` | `/api/v1/activities/${string}/${"join" | "leave" | "action"}`;
type Route = "/api/v1/admin" | "/api/v1/auth/redeem" | "/api/v1/auth/logout" | "/api/v1/bootstrap" | "/api/v1/profile"
  | "/api/v1/users" | `/api/v1/users/${string}` | `/api/v1/avatars/${string}` | "/api/v1/channels"
  | "/api/v1/read-states" | "/api/v1/messages/search" | `/api/v1/message-images/${string}` | MessageReactionRoute
  | ChannelRoute | ChannelReadRoute | MessageRoute | MessageItemRoute | MessagePinRoute | ChannelPinsRoute | VoiceRoute | ActivityRoute;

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
    body?: AdminAction | RedeemRequest | SendMessageRequest | UpdateMessageRequest | UpdateProfileRequest
      | CreateChannelRequest | UpdateChannelRequest | SetMessageReactionRequest | MarkChannelReadRequest
      | VoiceDeafenRequest | VoiceScreenMetaRequest | VoiceScreenWatchingRequest
      | CreateActivityRequest | JoinActivityRequest | ActivityActionRequest;
    method?: "GET" | "POST" | "PATCH" | "DELETE";
    query?: URLSearchParams;
    signal?: AbortSignal;
    timeout?: number;
  } = {},
): Promise<Response> {
  const headers = new Headers({ Accept: "application/json" });
  if (options.token) headers.set("Authorization", `Bearer ${options.token}`);
  if (options.body) headers.set("Content-Type", "application/json");
  const url = new URL(route, profile.origin);
  if (options.query) url.search = options.query.toString();
  const deadline = AbortSignal.timeout(options.timeout ?? 10_000);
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
  const retryAfter = error?.retry_after ?? Number(response.headers.get("Retry-After"));
  throw new HttpError(response.status, error?.code,
    Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : undefined);
}

function isAccessToken(value: Partial<AccessToken> | null) {
  return value && typeof value.id === "string" && (value.user_id === null || typeof value.user_id === "string")
    && (value.created_by === null || typeof value.created_by === "string")
    && (value.kind === "registration" || value.kind === "device_login" || value.kind === "session")
    && (value.status === "active" || value.status === "expired" || value.status === "used" || value.status === "revoked")
    && typeof value.created_at === "string" && Number.isFinite(Date.parse(value.created_at))
    && typeof value.expires_at === "string" && Number.isFinite(Date.parse(value.expires_at))
    && Number.isInteger(value.use_count) && Number.isInteger(value.max_uses);
}

export async function adminSnapshot(profile: ServerProfile, token: string, signal?: AbortSignal): Promise<AdminSnapshot> {
  const response = await request(profile, "/api/v1/admin", { token, signal });
  const result = await response.json() as AdminSnapshot;
  if (!result || !Array.isArray(result.users) || !result.users.every(isAccountProfile)
    || !Array.isArray(result.connected) || !result.connected.every((id) => typeof id === "string")
    || !Array.isArray(result.tokens) || !result.tokens.every(isAccessToken)) {
    throw new Error("Сервер вернул некорректные данные управления.");
  }
  return result;
}

export async function adminAction(profile: ServerProfile, token: string, body: AdminAction): Promise<AdminResult> {
  const response = await request(profile, "/api/v1/admin", { token, method: "POST", body });
  const result = await response.json() as AdminResult;
  if (!result || (result.secret !== null && (typeof result.secret !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(result.secret)))) {
    throw new Error("Сервер вернул некорректный результат операции.");
  }
  return result;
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

export function isChannel(value: unknown): value is Channel {
  if (!value || typeof value !== "object") return false;
  const channel = value as Partial<Channel>;
  return typeof channel.id === "string" && typeof channel.slug === "string"
    && typeof channel.name === "string"
    && (channel.kind === "text" || channel.kind === "voice")
    && typeof channel.position === "number" && Number.isInteger(channel.position);
}

export function isChannelReadState(value: unknown): value is ChannelReadState {
  if (!value || typeof value !== "object") return false;
  const state = value as Partial<ChannelReadState>;
  return typeof state.channel_id === "string" && state.channel_id.length > 0
    && isCursor(state.last_read_seq)
    && isCursor(state.latest_seq)
    && typeof state.unread_count === "number" && Number.isInteger(state.unread_count) && state.unread_count >= 0
    && (state.first_unread_seq === undefined || (isCursor(state.first_unread_seq) && state.first_unread_seq !== "0"));
}

export async function bootstrap(profile: ServerProfile, token: string): Promise<Bootstrap> {
  const response = await request(profile, "/api/v1/bootstrap", { token });
  const value = (await response.json()) as Bootstrap | null;
  if (!value || !isAccountProfile(value.user) || !Array.isArray(value.channels) || !value.channels.every(isChannel)
    || (value.read_states !== undefined && (!Array.isArray(value.read_states) || !value.read_states.every(isChannelReadState)))) {
    throw new Error("Сервер вернул некорректный список каналов.");
  }
  return value;
}

export async function listReadStates(
  profile: ServerProfile, token: string, signal?: AbortSignal,
): Promise<ChannelReadState[]> {
  const response = await request(profile, "/api/v1/read-states", { token, signal });
  const value: unknown = await response.json();
  if (!Array.isArray(value) || !value.every(isChannelReadState)) {
    throw new Error("Сервер вернул некорректное состояние прочтения.");
  }
  return value;
}

export async function markChannelRead(
  profile: ServerProfile, token: string, channelId: string, body: MarkChannelReadRequest, signal?: AbortSignal,
): Promise<ChannelReadState> {
  const response = await request(profile, `/api/v1/channels/${encodeURIComponent(channelId)}/read`, {
    token, method: "POST", body, signal,
  });
  const value: unknown = await response.json();
  if (!isChannelReadState(value) || value.channel_id !== channelId) {
    throw new Error("Сервер вернул некорректное состояние прочтения.");
  }
  return value;
}

export async function listChannels(profile: ServerProfile, token: string, signal: AbortSignal): Promise<Channel[]> {
  const response = await request(profile, "/api/v1/channels", { token, signal });
  const value: unknown = await response.json();
  if (!Array.isArray(value) || !value.every(isChannel)) {
    throw new Error("Сервер вернул некорректный список каналов.");
  }
  return value;
}

export async function createChannel(
  profile: ServerProfile, token: string, body: CreateChannelRequest,
): Promise<Channel> {
  const response = await request(profile, "/api/v1/channels", { token, method: "POST", body });
  const value: unknown = await response.json();
  if (!isChannel(value)) {
    throw new Error("Сервер вернул некорректный канал.");
  }
  return value;
}

export async function updateChannel(
  profile: ServerProfile, token: string, channelId: string, body: UpdateChannelRequest,
): Promise<Channel> {
  const response = await request(profile, `/api/v1/channels/${encodeURIComponent(channelId)}`, {
    token, method: "PATCH", body,
  });
  const value: unknown = await response.json();
  if (!isChannel(value)) {
    throw new Error("Сервер вернул некорректный канал.");
  }
  return value;
}

export async function deleteChannel(profile: ServerProfile, token: string, channelId: string): Promise<void> {
  await request(profile, `/api/v1/channels/${encodeURIComponent(channelId)}`, { token, method: "DELETE" });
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
  return typeof profile.nickname === "string" && (profile.role === "founder" || profile.role === "admin" || profile.role === "member")
    && (profile.status === null || typeof profile.status === "string")
    && (profile.bio === null || typeof profile.bio === "string");
}

export function isMemberSummary(value: unknown): value is MemberSummary {
  return isUser(value)
    && (!("nickname" in value) || typeof value.nickname === "string")
    && (!("status" in value) || typeof value.status === "string");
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
  profile: ServerProfile, token: string, id: string, signal?: AbortSignal,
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
  return requestVoiceToken(profile, token, channelId, "voice-token", signal);
}

export async function screenShareToken(
  profile: ServerProfile, token: string, channelId: string, signal: AbortSignal,
): Promise<VoiceToken> {
  return requestVoiceToken(profile, token, channelId, "screen-share-token", signal);
}

async function requestVoiceToken(
  profile: ServerProfile, token: string, channelId: string,
  route: "voice-token" | "screen-share-token", signal: AbortSignal,
): Promise<VoiceToken> {
  const response = await request(profile, `/api/v1/channels/${encodeURIComponent(channelId)}/${route}`,
    { token, method: "POST", signal });
  const grant = (await response.json()) as Partial<VoiceToken> | null;
  if (!grant || typeof grant.token !== "string" || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(grant.token)
    || typeof grant.expires_at !== "string" || !Number.isFinite(Date.parse(grant.expires_at))) {
    throw new Error("Некорректный голосовой токен");
  }
  return { token: grant.token, expires_at: grant.expires_at };
}

export async function publishVoiceDeafened(
  profile: ServerProfile, token: string, channelId: string, deafened: boolean, signal: AbortSignal,
): Promise<void> {
  await request(profile, `/api/v1/channels/${encodeURIComponent(channelId)}/voice-deafen`,
    { token, method: "POST", body: { deafened }, signal });
}

export async function publishScreenShareMeta(
  profile: ServerProfile, token: string, channelId: string, body: VoiceScreenMetaRequest, signal: AbortSignal,
): Promise<void> {
  await request(profile, `/api/v1/channels/${encodeURIComponent(channelId)}/screen-share/meta`,
    { token, method: "POST", body, signal });
}

export async function publishScreenShareWatching(
  profile: ServerProfile, token: string, channelId: string, body: VoiceScreenWatchingRequest, signal: AbortSignal,
): Promise<void> {
  await request(profile, `/api/v1/channels/${encodeURIComponent(channelId)}/screen-share/watching`,
    { token, method: "POST", body, signal });
}

export async function publishScreenSharePreview(
  profile: ServerProfile, token: string, channelId: string, blob: Blob, signal: AbortSignal,
): Promise<void> {
  if (!screenPreviewTypes.includes(blob.type)) {
    throw new Error("Некорректный формат превью.");
  }
  const url = new URL(`/api/v1/channels/${encodeURIComponent(channelId)}/screen-share/preview`, profile.origin);
  const deadline = AbortSignal.timeout(10_000);
  const response = await fetch(url, {
    method: "POST",
    body: blob,
    headers: new Headers({
      Authorization: `Bearer ${token}`,
      "Content-Type": blob.type,
    }),
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.any([signal, deadline]),
  });
  if (response.ok) return;
  const error = (await response.json().catch(() => undefined)) as Partial<ApiError> | undefined;
  throw new HttpError(response.status, error?.code);
}

export async function readScreenSharePreview(
  profile: ServerProfile, token: string, channelId: string, userId: string, signal?: AbortSignal,
): Promise<Blob> {
  const response = await request(
    profile,
    `/api/v1/channels/${encodeURIComponent(channelId)}/screen-share/preview/${encodeURIComponent(userId)}`,
    { token, signal, timeout: 10_000 },
  );
  const contentType = response.headers.get("Content-Type")?.split(";", 1)[0].trim().toLowerCase() ?? "";
  if (!screenPreviewTypes.includes(contentType)) {
    throw new Error("Некорректный формат превью.");
  }
  const blob = await response.blob();
  return blob.type === contentType ? blob : blob.slice(0, blob.size, contentType);
}

function messageRoute(channelId: string): MessageRoute {
  return `/api/v1/channels/${encodeURIComponent(channelId)}/messages`;
}

function messageItemRoute(channelId: string, messageId: string): MessageItemRoute {
  return `/api/v1/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}`;
}

function messagePinRoute(channelId: string, messageId: string): MessagePinRoute {
  return `/api/v1/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}/pin`;
}

function channelPinsRoute(channelId: string): ChannelPinsRoute {
  return `/api/v1/channels/${encodeURIComponent(channelId)}/pins`;
}

function isCursor(value: unknown): value is string {
  return typeof value === "string" && /^(0|[1-9][0-9]{0,18})$/.test(value)
    && BigInt(value) <= 9223372036854775807n;
}

function isIsoTime(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function isMessageReply(value: unknown): value is MessageReply {
  if (!value || typeof value !== "object") return false;
  const reply = value as Partial<MessageReply>;
  if (typeof reply.id !== "string" || reply.id.length === 0) return false;
  if (reply.status === "deleted") return true;
  if (reply.status === "available") {
    return isUser(reply.author) && typeof reply.body === "string";
  }
  return false;
}

function isMessageImage(value: unknown): value is MessageImage {
  if (!value || typeof value !== "object") return false;
  const { id, width, height } = value as MessageImage;
  return typeof id === "string" && id.length > 0
    && [width, height].every((side) => Number.isInteger(side) && side > 0 && side <= 8192);
}

function isMessageReaction(value: unknown): value is MessageReaction {
  if (!value || typeof value !== "object") return false;
  const { emoji, user_ids } = value as MessageReaction;
  return typeof emoji === "string" && emoji.length > 0 && emoji.length <= 64
    && Array.isArray(user_ids) && user_ids.length > 0
    && user_ids.every((id) => typeof id === "string" && id.length > 0);
}

export function isMessage(value: unknown, channelId?: string): value is Message {
  if (!value || typeof value !== "object") return false;
  const message = value as Partial<Message>;
  const hasPinnedAt = message.pinned_at !== undefined;
  const hasPinnedBy = message.pinned_by !== undefined;
  return typeof message.channel_id === "string"
    && (channelId === undefined || message.channel_id === channelId) && typeof message.id === "string"
    && typeof message.client_message_id === "string" && isCursor(message.seq)
    && message.seq !== "0" && typeof message.body === "string"
    && isIsoTime(message.created_at)
    && (message.edited_at === undefined || isIsoTime(message.edited_at))
    && hasPinnedAt === hasPinnedBy
    && (!hasPinnedAt || (isIsoTime(message.pinned_at) && isUser(message.pinned_by)))
    && (message.reply_to === undefined || isMessageReply(message.reply_to))
    && (message.revision === undefined || isCursor(message.revision))
    && (message.images === undefined || (Array.isArray(message.images)
      && message.images.length <= MAX_MESSAGE_IMAGES && message.images.every(isMessageImage)))
    && (message.reactions === undefined || (Array.isArray(message.reactions)
      && message.reactions.length <= MAX_MESSAGE_REACTIONS && message.reactions.every(isMessageReaction)))
    && (message.kind === undefined || (message.kind === "pin_notice" && !!message.reply_to && !hasPinnedAt))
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
    || (result.next_after !== null && !isCursor(result.next_after))
    || (result.history_version !== undefined && typeof result.history_version !== "string")) {
    throw new Error("Сервер вернул некорректную страницу сообщений.");
  }
  return {
    messages: result.messages, snapshot_seq: result.snapshot_seq,
    next_before: result.next_before, next_after: result.next_after,
    ...(result.history_version === undefined ? {} : { history_version: result.history_version }),
  };
}

export async function searchMessages(
  profile: ServerProfile, token: string, search: MessageSearchQuery, signal?: AbortSignal,
): Promise<MessageSearchPage> {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(search)) {
    if (value !== undefined) query.set(key, String(value));
  }
  const response = await request(profile, "/api/v1/messages/search", { token, query, signal });
  const result = await response.json() as Partial<MessageSearchPage> | null;
  const offset = search.offset ?? 0;
  const limit = search.limit ?? DEFAULT_SEARCH_LIMIT;
  if (!result || !Array.isArray(result.messages) || result.messages.length > limit
    || !result.messages.every((message) => isMessage(message) && message.kind === undefined)
    || typeof result.total_count !== "number" || !Number.isSafeInteger(result.total_count) || result.total_count < 0
    || result.messages.length !== Math.max(0, Math.min(limit, result.total_count - offset))) {
    throw new Error("Сервер вернул некорректную страницу поиска.");
  }
  const next = offset + result.messages.length;
  const hasMore = next < result.total_count;
  if (result.has_more !== hasMore || result.next_offset !== (hasMore && next <= MAX_SEARCH_OFFSET ? next : null)) {
    throw new Error("Сервер вернул некорректную страницу поиска.");
  }
  return {
    messages: result.messages, total_count: result.total_count, has_more: hasMore, next_offset: result.next_offset,
  };
}

export async function sendMessage(
  profile: ServerProfile, token: string, channelId: string, body: SendMessageRequest,
  signal?: AbortSignal,
): Promise<Message> {
  const response = await request(profile, messageRoute(channelId), {
    token, method: "POST", body, signal, timeout: body.images?.length ? 120_000 : undefined,
  });
  const message: unknown = await response.json();
  if (!isMessage(message, channelId) || message.client_message_id !== body.client_message_id
    || (message.body !== body.body && !(response.status === 200 && message.edited_at))
    || message.reply_to?.id !== body.reply_to_id
    || (message.images?.length ?? 0) !== (body.images?.length ?? 0)) {
    throw new Error("Сервер вернул некорректное подтверждение отправки.");
  }
  return message;
}

export async function readMessageImage(
  profile: ServerProfile, token: string, id: string, signal?: AbortSignal,
): Promise<Blob> {
  const response = await request(profile, `/api/v1/message-images/${encodeURIComponent(id)}`, {
    token, signal, timeout: 60_000,
  });
  const blob = await response.blob();
  if (!messageImageTypes.includes(blob.type)) throw new Error("Сервер вернул неизвестный формат изображения.");
  return blob;
}

export async function setMessageReaction(
  profile: ServerProfile, token: string, channelId: string, messageId: string,
  body: SetMessageReactionRequest, signal?: AbortSignal,
): Promise<Message> {
  const response = await request(profile, `${messageItemRoute(channelId, messageId)}/reactions`, {
    token, method: "POST", body, signal,
  });
  const message: unknown = await response.json();
  if (!isMessage(message, channelId) || message.id !== messageId || message.kind !== undefined) {
    throw new Error("Сервер вернул некорректное обновление реакций.");
  }
  return message;
}

export async function updateMessage(
  profile: ServerProfile, token: string, channelId: string, messageId: string,
  body: UpdateMessageRequest, signal?: AbortSignal,
): Promise<Message> {
  const response = await request(profile, messageItemRoute(channelId, messageId), {
    token, method: "PATCH", body, signal,
  });
  const message: unknown = await response.json();
  if (!isMessage(message, channelId) || message.id !== messageId || message.body !== body.body) {
    throw new Error("Сервер вернул некорректное обновление сообщения.");
  }
  return message;
}

export async function deleteMessage(
  profile: ServerProfile, token: string, channelId: string, messageId: string, signal?: AbortSignal,
): Promise<void> {
  await request(profile, messageItemRoute(channelId, messageId), { token, method: "DELETE", signal });
}

export async function listPins(
  profile: ServerProfile, token: string, channelId: string, signal?: AbortSignal,
): Promise<Message[]> {
  const response = await request(profile, channelPinsRoute(channelId), { token, signal });
  const value: unknown = await response.json();
  if (!Array.isArray(value) || !value.every((message) => isMessage(message, channelId) && message.pinned_at !== undefined)) {
    throw new Error("Сервер вернул некорректный список закреплённых сообщений.");
  }
  return value;
}

export async function pinMessage(
  profile: ServerProfile, token: string, channelId: string, messageId: string, signal?: AbortSignal,
): Promise<Message> {
  const response = await request(profile, messagePinRoute(channelId, messageId), {
    token, method: "POST", signal,
  });
  const message: unknown = await response.json();
  if (!isMessage(message, channelId) || message.id !== messageId || message.pinned_at === undefined) {
    throw new Error("Сервер вернул некорректное закрепление сообщения.");
  }
  return message;
}

export async function unpinMessage(
  profile: ServerProfile, token: string, channelId: string, messageId: string, signal?: AbortSignal,
): Promise<Message> {
  const response = await request(profile, messagePinRoute(channelId, messageId), {
    token, method: "DELETE", signal,
  });
  const message: unknown = await response.json();
  if (!isMessage(message, channelId) || message.id !== messageId || message.pinned_at !== undefined) {
    throw new Error("Сервер вернул некорректное открепление сообщения.");
  }
  return message;
}

function isActivityKind(value: unknown): boolean {
  return value === "chess";
}

function isActivityPhase(value: unknown): boolean {
  return value === "lobby" || value === "playing" || value === "finished";
}

export function isActivitySummary(value: unknown): value is ActivitySummary {
  if (!value || typeof value !== "object") return false;
  const entry = value as Partial<ActivitySummary>;
  return typeof entry.id === "string" && entry.id.length > 0
    && typeof entry.channel_id === "string" && entry.channel_id.length > 0
    && isActivityKind(entry.kind)
    && isActivityPhase(entry.phase)
    && typeof entry.created_by === "string" && entry.created_by.length > 0
    && isIsoTime(entry.created_at)
    && Array.isArray(entry.player_ids) && entry.player_ids.every((id) => typeof id === "string" && id.length > 0)
    && typeof entry.max_players === "number" && Number.isInteger(entry.max_players) && entry.max_players > 0
    && typeof entry.spectator_count === "number" && Number.isInteger(entry.spectator_count) && entry.spectator_count >= 0
    && typeof entry.revision === "number" && Number.isSafeInteger(entry.revision) && entry.revision >= 0
    && (entry.meta === undefined || typeof entry.meta === "string");
}

function isActivitySeat(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const seat = value as { slot?: unknown; user_id?: unknown; disconnected_until?: unknown };
  return typeof seat.slot === "string" && seat.slot.length > 0
    && typeof seat.user_id === "string" && seat.user_id.length > 0
    && (seat.disconnected_until === undefined || isIsoTime(seat.disconnected_until));
}

export function isActivityState(value: unknown): value is ActivityState {
  if (!value || typeof value !== "object") return false;
  const state = value as Partial<ActivityState>;
  return typeof state.id === "string" && state.id.length > 0
    && typeof state.channel_id === "string" && state.channel_id.length > 0
    && isActivityKind(state.kind)
    && isActivityPhase(state.phase)
    && typeof state.created_by === "string" && state.created_by.length > 0
    && isIsoTime(state.created_at)
    && typeof state.revision === "number" && Number.isSafeInteger(state.revision) && state.revision >= 0
    && isIsoTime(state.server_now)
    && Array.isArray(state.seats) && state.seats.every(isActivitySeat)
    && Array.isArray(state.spectator_ids) && state.spectator_ids.every((id) => typeof id === "string" && id.length > 0)
    && Boolean(state.payload && typeof state.payload === "object"
      && "kind" in state.payload && isActivityKind((state.payload as { kind?: unknown }).kind)
      && "data" in state.payload && typeof (state.payload as { data?: unknown }).data === "object"
      && (state.payload as { data?: unknown }).data !== null);
}

export async function listActivities(
  profile: ServerProfile, token: string, signal?: AbortSignal,
): Promise<ActivitySummary[]> {
  const response = await request(profile, "/api/v1/activities", { token, signal });
  const value: unknown = await response.json();
  if (!Array.isArray(value) || !value.every(isActivitySummary)) {
    throw new Error("Сервер вернул некорректный список активностей.");
  }
  return value;
}

export async function createActivity(
  profile: ServerProfile, token: string, channelId: string, body: CreateActivityRequest, signal?: AbortSignal,
): Promise<ActivityState> {
  const response = await request(profile, `/api/v1/channels/${encodeURIComponent(channelId)}/activities`, {
    token, method: "POST", body, signal,
  });
  const value: unknown = await response.json();
  if (!isActivityState(value)) {
    throw new Error("Сервер вернул некорректную активность.");
  }
  return value;
}

export async function getActivity(
  profile: ServerProfile, token: string, activityId: string, signal?: AbortSignal,
): Promise<ActivityState> {
  const response = await request(profile, `/api/v1/activities/${encodeURIComponent(activityId)}`, { token, signal });
  const value: unknown = await response.json();
  if (!isActivityState(value)) {
    throw new Error("Сервер вернул некорректную активность.");
  }
  return value;
}

export async function joinActivity(
  profile: ServerProfile, token: string, activityId: string, body: JoinActivityRequest = {}, signal?: AbortSignal,
): Promise<ActivityState> {
  const response = await request(profile, `/api/v1/activities/${encodeURIComponent(activityId)}/join`, {
    token, method: "POST", body, signal,
  });
  const value: unknown = await response.json();
  if (!isActivityState(value)) {
    throw new Error("Сервер вернул некорректную активность.");
  }
  return value;
}

export async function leaveActivity(
  profile: ServerProfile, token: string, activityId: string, signal?: AbortSignal,
): Promise<void> {
  await request(profile, `/api/v1/activities/${encodeURIComponent(activityId)}/leave`, {
    token, method: "POST", signal,
  });
}

export async function sendActivityAction(
  profile: ServerProfile, token: string, activityId: string, body: ActivityActionRequest, signal?: AbortSignal,
): Promise<ActivityState> {
  const response = await request(profile, `/api/v1/activities/${encodeURIComponent(activityId)}/action`, {
    token, method: "POST", body, signal,
  });
  const value: unknown = await response.json();
  if (!isActivityState(value)) {
    throw new Error("Сервер вернул некорректное состояние активности.");
  }
  return value;
}

export async function deleteActivity(
  profile: ServerProfile, token: string, activityId: string, signal?: AbortSignal,
): Promise<void> {
  await request(profile, `/api/v1/activities/${encodeURIComponent(activityId)}`, {
    token, method: "DELETE", signal,
  });
}
