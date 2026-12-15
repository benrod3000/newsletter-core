import { afterEach, describe, expect, it, vi } from "vitest";
import { issueReviewReceipt, verifyReviewReceipt } from "./broadcast-review";

const scope = { workspaceId: "w", campaignId: "c", userId: "u", revision: "rev1" };
const now = 1797321600000;
afterEach(() => vi.unstubAllEnvs());
describe("broadcast review receipt", () => {
  it("accepts only the same campaign, workspace, user and revision", () => {
    vi.stubEnv("JWT_SECRET", "test-only-secret");
    const receipt = issueReviewReceipt(scope, now);
    expect(verifyReviewReceipt(receipt, scope, now)).toBe(true);
    for (const key of Object.keys(scope) as (keyof typeof scope)[]) {
      expect(verifyReviewReceipt(receipt, { ...scope, [key]: "different" }, now)).toBe(false);
    }
  });
  it("rejects expiry, malformed tokens and tampering", () => {
    vi.stubEnv("JWT_SECRET", "test-only-secret");
    const receipt = issueReviewReceipt(scope, now);
    expect(verifyReviewReceipt(receipt, scope, now + 7200000)).toBe(false);
    expect(verifyReviewReceipt(null, scope, now)).toBe(false);
    expect(verifyReviewReceipt(receipt.slice(0,-1) + (receipt.endsWith("0") ? "1" : "0"), scope, now)).toBe(false);
  });
});
