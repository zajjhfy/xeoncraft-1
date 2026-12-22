import { describe, expect, it } from "vitest";
import {
  activityLabels, selectableActivityModes, visibleMemberActivityLabel, visibleSelfStatus,
} from "./activity-status";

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

  it("formats member activity labels without showing do_not_disturb text", () => {
    expect(visibleMemberActivityLabel("online", undefined)).toEqual({ text: activityLabels.online });
    expect(visibleMemberActivityLabel("online", "   ")).toEqual({ text: activityLabels.online });
    expect(visibleMemberActivityLabel("online", "В рейде")).toBeUndefined();
    expect(visibleMemberActivityLabel("away", undefined)).toEqual({ activity: "away", text: activityLabels.away });
    expect(visibleMemberActivityLabel("away", "В рейде")).toEqual({ activity: "away", text: activityLabels.away });
    expect(visibleMemberActivityLabel("do_not_disturb", undefined)).toBeUndefined();
    expect(visibleMemberActivityLabel("do_not_disturb", "В рейде")).toBeUndefined();
    expect(visibleMemberActivityLabel("offline", undefined)).toBeUndefined();
    expect(visibleMemberActivityLabel(undefined, "В рейде")).toBeUndefined();
  });
});
