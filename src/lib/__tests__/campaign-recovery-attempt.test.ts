import { describe, expect, it } from "vitest";
import { belongsToAttempt } from "../campaign-lifecycle";

describe("recovery attempt association", () => {
  const claim = "2026-12-13T12:00:00.000Z";
  it("rejects a job from an earlier attempt", () => {
    expect(belongsToAttempt("2026-12-13T11:59:59.999Z", claim)).toBe(false);
  });
  it("accepts a job created during the current attempt", () => {
    expect(belongsToAttempt("2026-12-13T12:00:01.000Z", claim)).toBe(true);
  });
  it("rejects missing or invalid timestamps", () => {
    expect(belongsToAttempt(claim, null)).toBe(false);
    expect(belongsToAttempt(null, claim)).toBe(false);
    expect(belongsToAttempt("invalid", claim)).toBe(false);
  });
});
