import { describe, expect, it } from "vitest";
import { activityLabels, selectableActivityModes, visibleSelfStatus } from "./activity-status";

describe("activity-status", () => {
  it("shows custom status for non-invisible modes when set", () => {
    expect(visibleSelfStatus("В рейде", "online")).toBe("В рейде");
    expect(visibleSelfStatus("В рейде", "away")).toBe("В рейде");
    expect(visibleSelfStatus("В рейде", "do_not_disturb")).toBe("В рейде");
    expect(visibleSelfStatus("В рейде", "offline")).toBe("В рейде");
  });

  it("hides custom status when invisible or empty", () => {
    expect(visibleSelfStatus("В рейде", "invisible")).toBeUndefined();
    expect(visibleSelfStatus("", "online")).toBeUndefined();
    expect(visibleSelfStatus("   ", "online")).toBeUndefined();
    expect(visibleSelfStatus(null, "online")).toBeUndefined();
    expect(visibleSelfStatus(undefined, "online")).toBeUndefined();
  });

  it("exposes selectable activity modes with labels", () => {
    expect(selectableActivityModes).toEqual(["online", "do_not_disturb", "invisible"]);
    for (const mode of selectableActivityModes) {
      expect(activityLabels[mode].length).toBeGreaterThan(0);
    }
  });
});
