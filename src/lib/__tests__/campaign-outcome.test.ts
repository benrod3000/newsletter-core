import { describe, expect, it } from "vitest";
import { campaignOutcome } from "../campaign-lifecycle";

describe("campaignOutcome", () => {
  it("keeps partial jobs sending", () => {
    expect(campaignOutcome({ sentCount: 12, failedCount: 1, remaining: 3 })).toMatchObject({ status: "sending", sent_count: 12 });
  });
  it("does not mark total failure sent", () => {
    expect(campaignOutcome({ sentCount: 0, failedCount: 5, remaining: 0 })).toMatchObject({ status: "draft", last_error: "All recipients failed" });
  });
  it("does not mark empty audiences sent", () => {
    expect(campaignOutcome({ sentCount: 0, failedCount: 0, remaining: 0 }).status).toBe("draft");
  });
  it("preserves partial failure information", () => {
    expect(campaignOutcome({ sentCount: 9, failedCount: 1, remaining: 0 })).toMatchObject({ status: "sent", sent_count: 9, last_error: "1 recipient(s) failed" });
  });
});
