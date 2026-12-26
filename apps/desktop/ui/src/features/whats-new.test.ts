import { describe, expect, it, vi } from "vitest";
import { parseChangelog } from "./changelog";
import { createWhatsNewSession } from "./whats-new";

const key = "xeoncraft.lastSeenVersion";
const releases = parseChangelog([7, 9, 6, 8, 11, 5, 10, 13].map((n) => "## [0.9." + n + "]\n- Test\n").join(""));

function fixture(values: Record<string, string> = {}) {
  const storage: Storage = {
    getItem: (name: string) => values[name] ?? null,
    setItem: vi.fn((name: string, value: string) => { values[name] = value; }),
    get length() { return Object.keys(values).length; },
    key: (index: number) => Object.keys(values)[index] ?? null,
    removeItem: vi.fn(), clear: vi.fn(),
  };
  const session = createWhatsNewSession(() => storage);
  function enter(current: string) {
    const pending = session.pending(current, releases);
    if (!pending.length) session.acknowledge(current);
    return pending.map((release) => release.version);
  }
  return { storage, values, session, enter };
}

describe("what's new after sign in", () => {
  it("initializes a clean install silently even if the updater wrote a key during startup", () => {
    const { values, enter } = fixture({ unrelated: "1" });
    values.lastNotifiedVersion = "0.9.7";
    expect(enter("0.9.6")).toEqual([]);
    expect(values[key]).toBe("0.9.6");
  });

  it.each(["xeoncraft.appearance", "xeoncraft.theme", "xeoncraft.voice.devices", "xeoncraft.sidebarWidth",
    "xeoncraft.sounds.volumes", "lastNotifiedVersion"])("migrates %s to the current release only", (name) => {
    const { enter, session, values } = fixture({ [name]: "1" });
    expect(enter("0.9.7")).toEqual(["0.9.7"]);
    expect(values[key]).toBeUndefined();
    session.acknowledge("0.9.7");
    expect(values[key]).toBe("0.9.7");
    expect(enter("0.9.7")).toEqual([]);
    expect(fixture(values).enter("0.9.7")).toEqual([]);
  });

  it("shows a real update once even when persistence fails on close", () => {
    const { enter, storage, session } = fixture({ [key]: "v0.9.5" });
    expect(enter("0.9.6")).toEqual(["0.9.6"]);
    storage.setItem = () => { throw new Error("quota"); };
    session.acknowledge("0.9.6");
    expect(enter("0.9.6")).toEqual([]);
  });

  it("limits skipped releases to the newest five within the update range", () => {
    const { enter } = fixture({ [key]: "0.9.5" });
    expect(enter("0.9.11")).toEqual(["0.9.11", "0.9.10", "0.9.9", "0.9.8", "0.9.7"]);
    expect(enter("0.9.8")).toEqual(["0.9.8", "0.9.7", "0.9.6"]);
  });

  it("acknowledges empty hotfixes, missing migrations and malformed saved versions silently", () => {
    const cases: Record<string, string>[] = [{ [key]: "0.9.11" }, { "xeoncraft.theme": "forest" }, { [key]: "bad" }];
    for (const values of cases) {
      const state = fixture(values);
      expect(state.enter("0.9.12")).toEqual([]);
      expect(state.values[key]).toBe("0.9.12");
    }
  });

  it("keeps the highest seen version on downgrade and repeat", () => {
    const { enter, storage } = fixture({ [key]: "0.9.7" });
    expect(enter("0.9.6")).toEqual([]);
    expect(enter("0.9.7")).toEqual([]);
    expect(storage.setItem).not.toHaveBeenCalled();
  });

  it("tolerates blocked storage", () => {
    const session = createWhatsNewSession(() => { throw new Error("blocked"); });
    expect(session.pending("0.9.6", releases)).toEqual([]);
    expect(() => session.acknowledge("0.9.6")).not.toThrow();
  });
});
