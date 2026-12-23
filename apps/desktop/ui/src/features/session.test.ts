import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkUpdate, desktopBootstrap, forgetSession, installUpdate, setDevtools } from "../native/desktop";
import { AppUpdater } from "./app-updater";
import { useSession } from "./session";

vi.mock("../native/desktop", async (importOriginal) => ({
  ...await importOriginal<typeof import("../native/desktop")>(),
  desktopBootstrap: vi.fn(),
  forgetSession: vi.fn().mockResolvedValue(undefined),
  setDevtools: vi.fn().mockResolvedValue(undefined),
  checkUpdate: vi.fn().mockResolvedValue({
    current_version: "0.1.0", available: { version: "0.2.0" }, downloaded: true,
  }),
  installUpdate: vi.fn().mockResolvedValue(undefined),
}));

const profile = { origin: "https://server.example", server_id: "server-id" };
const token = "saved-session";

beforeEach(() => {
  vi.clearAllMocks();
  useSession.setState(useSession.getInitialState());
  vi.mocked(desktopBootstrap).mockResolvedValue({
    profile, token, storage_unavailable: false, can_change_server: true, devtools_enabled: false,
  });
});

describe("session developer tools", () => {
  const user = { id: "owner-id", nickname: "owner", display_name: "Owner", status: null, bio: null };

  it.each(["founder", "admin", "member"] as const)("checks the %s role before enabling DevTools", async (role) => {
    vi.stubGlobal("fetch", async () => Response.json({ user: { ...user, role }, channels: [] }));

    await useSession.getState().initialize(new AppUpdater());
    expect(useSession.getState().data?.user.role).toBe(role);
    await useSession.getState().toggleDevtools();

    if (role === "founder") {
      expect(setDevtools).toHaveBeenCalledExactlyOnceWith(true, token);
    } else {
      expect(setDevtools).not.toHaveBeenCalled();
    }
  });

  it("disables DevTools without restoring a token when the session expires", async () => {
    vi.mocked(desktopBootstrap).mockResolvedValue({
      profile, token, storage_unavailable: false, can_change_server: true, devtools_enabled: true,
    });
    vi.stubGlobal("fetch", async () => Response.json({ code: "SESSION_INVALID" }, { status: 401 }));

    await useSession.getState().initialize(new AppUpdater());

    expect(forgetSession).toHaveBeenCalledTimes(1);
    expect(setDevtools).toHaveBeenCalledExactlyOnceWith(false, null);
    expect(useSession.getState().token).toBeNull();
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("session recovery after an update", () => {
  it("installs the available update when the server cannot load a saved session", async () => {
    vi.stubGlobal("fetch", async () => new Response(null, { status: 503 }));

    await useSession.getState().initialize(new AppUpdater());

    expect(installUpdate).toHaveBeenCalledExactlyOnceWith("0.2.0");
    expect(forgetSession).not.toHaveBeenCalled();
    expect(useSession.getState()).toMatchObject({ token, data: null, error: "" });
  });

  it("clears an invalid session without installing an update", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ code: "SESSION_INVALID" }, { status: 401 }));

    await useSession.getState().initialize(new AppUpdater());

    expect(checkUpdate).not.toHaveBeenCalled();
    expect(forgetSession).toHaveBeenCalledTimes(1);
    expect(useSession.getState().token).toBeNull();
  });
});
