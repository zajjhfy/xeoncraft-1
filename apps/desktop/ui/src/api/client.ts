import type {
  ApiError, Bootstrap, RedeemRequest, ServerProfile, SessionGrant,
} from "../generated/protocol";

type Route = "/api/v1/auth/redeem" | "/api/v1/auth/logout" | "/api/v1/bootstrap";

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
  options: { token?: string; body?: RedeemRequest; method?: "GET" | "POST" } = {},
): Promise<Response> {
  const headers = new Headers({ Accept: "application/json" });
  if (options.token) headers.set("Authorization", `Bearer ${options.token}`);
  if (options.body) headers.set("Content-Type", "application/json");
  const response = await fetch(new URL(route, profile.origin), {
    method: options.method ?? "GET",
    body: options.body ? JSON.stringify(options.body) : undefined,
    headers,
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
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
    !value || !value.user || typeof value.user.id !== "string"
    || typeof value.user.display_name !== "string" || !Array.isArray(value.channels)
    || value.channels.some((channel) =>
      !channel || typeof channel.id !== "string" || typeof channel.name !== "string"
      || (channel.kind !== "text" && channel.kind !== "voice"))
  ) {
    throw new Error("Сервер вернул некорректный список каналов.");
  }
  return value;
}

export async function logout(profile: ServerProfile, token: string): Promise<void> {
  await request(profile, "/api/v1/auth/logout", { method: "POST", token });
}
