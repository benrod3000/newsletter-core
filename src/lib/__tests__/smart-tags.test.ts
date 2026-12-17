import { describe, expect, it } from "vitest";
import { recordedActivityTags } from "../automations/smart-tags";
describe("recorded activity labels", () => {
  it("does not infer disinterest when no events were recorded", () => {
    expect(recordedActivityTags(0, 0)).toEqual([]);
  });
  it("describes events, not identity, preferences or human intent", () => {
    expect(recordedActivityTags(3, 2)).toEqual(["recorded-open-activity", "recorded-click-activity"]);
    expect(recordedActivityTags(0, 1)).toEqual(["recorded-click-activity"]);
    expect(recordedActivityTags(1, 0)).toEqual(["recorded-open-activity"]);
  });
  it.each([[null, 0], [1, undefined], [-1, 1], [0, 0.5], ["1", 0]])("distinguishes unavailable evidence: %s %s", (opens, clicks) => {
    expect(recordedActivityTags(opens, clicks)).toBeNull();
  });
});
