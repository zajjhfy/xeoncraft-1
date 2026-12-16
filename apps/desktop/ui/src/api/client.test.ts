import { afterEach, describe, expect, it, vi } from "vitest";
import { bootstrap, HttpError, redeem } from "./client";

const profile = {
  origin: "https://host.example.ts.net",
  server_id: "8a5e60bd-9ad9-4521-ae8a-b2caba17490e",
};

afterEach(() => vi.unstubAllGlobals());

describe("app API calls", () => {
  it("sends a code only to the selected origin without cookies or redirects", async () => {
    const fetch = vi.fn(async () => Response.json({
      token: "A".repeat(43), expires_at: "2027-01-01T00:00:00Z",
    }));
    vi.stubGlobal("fetch", fetch);
    await redeem(profile, { code: "invitation", purpose: "registration", nickname: "lena", display_name: "Лена" });
    expect(fetch).toHaveBeenCalledWith(
      new URL("/api/v1/auth/redeem", profile.origin),
      expect.objectContaining({ credentials: "omit", redirect: "error", method: "POST" }),
    );
    const options = fetch.mock.calls[0] as unknown as [URL, RequestInit];
    expect(new Headers(options[1].headers).has("Authorization")).toBe(false);
  });

  it("exposes the server's 429 and wait time", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ code: "RATE_LIMITED" }, {
      status: 429, headers: { "Retry-After": "24" },
    }));
    await expect(redeem(profile, { code: "wrong", purpose: "device_login" }))
      .rejects.toMatchObject({ status: 429, code: "RATE_LIMITED", retryAfter: 24 });
  });

  it("reports an expired session", async () => {
    const fetch = vi.fn(async () => Response.json({ code: "SESSION_INVALID" }, { status: 401 }));
    vi.stubGlobal("fetch", fetch);
    await expect(bootstrap(profile, "session-token")).rejects.toBeInstanceOf(HttpError);
    expect(fetch).toHaveBeenCalledWith(new URL("/api/v1/bootstrap", profile.origin), expect.any(Object));
    const options = fetch.mock.calls[0] as unknown as [URL, RequestInit];
    expect(new Headers(options[1].headers).get("Authorization")).toBe("Bearer session-token");
  });
});
