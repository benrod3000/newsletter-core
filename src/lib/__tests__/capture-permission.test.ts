import { describe, it, expect } from "vitest";
import { newCapturePermission, MARKETING_NOTICE, ANALYTICS_NOTICE } from "../capture-permission";
import { readFileSync } from "node:fs";

const version = "capture-analytics-v1";

describe("new Capture Form contacts", () => {
  it("keeps email permission separate from a strict tracking opt-in", () => {
    for (const choice of [undefined, null, false, "true", 1, {}]) {
      expect(newCapturePermission(true, choice, version)).toMatchObject({
        consent_email_marketing: true, consent_analytics_tracking: false, consent_text: MARKETING_NOTICE,
      });
    }
  });
  it("records versioned choices together with the displayed wording", () => {
    expect(newCapturePermission(true, true, version)).toEqual({
      consent_email_marketing: true, consent_analytics_tracking: true,
      consent_text: MARKETING_NOTICE + " " + ANALYTICS_NOTICE, consent_version: version,
    });
  });
  it("does not take tracking permission on a one-time form or older client", () => {
    expect(newCapturePermission(false, true, version)).toMatchObject({
      consent_email_marketing: false, consent_analytics_tracking: false,
    });
    expect(newCapturePermission(true, true, undefined).consent_analytics_tracking).toBe(false);
    expect(newCapturePermission(true, true, "other").consent_analytics_tracking).toBe(false);
  });
  it("limits new permission writes to the insert, including after an insert race", () => {
    const route = readFileSync("app/api/public/forms/[id]/submit/route.ts", "utf8");
    expect(route).toContain("...permission,");
    const existing = route.slice(route.indexOf("const updates: Record"));
    expect(existing).not.toMatch(/analytics_consent|consent_analytics_tracking|\.\.\.permission/);
    expect(route).toContain("body.displayed_subscription !== subscribes");
    expect(route).toContain("permission.consent_analytics_tracking && !permissionError && savedPermission?.consent_analytics_tracking === true");
  });
});
