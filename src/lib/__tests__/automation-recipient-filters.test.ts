import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The old worker selected subscribers once and dispatched directly, and an
 * external webhook falsely recorded success. Until a new safe worker exists,
 * the correct recipient set is empty, regardless of saved trigger flags.
 * A replacement must prove tenant, confirmation, suppression and current
 * marketing consent checks for email, list ownership and current suppression
 * checks for membership, and durable per-recipient dispatch/outcome fencing.
 * The former structural recipient-query assertions remain in Git history.
 */
function code(path: string) {
  return readFileSync(join(process.cwd(), path), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
}

describe("retired automation entry points", () => {
  it("cannot query, claim, send, or change memberships through the cron route", () => {
    const src = code("app/api/admin/automations/process/route.ts");
    expect(src).not.toMatch(/getSupabaseClient|sendEmail|sendCampaignBlast|\.from\(|\.upsert\(|\.update\(|\.insert\(/);
    expect(src).toMatch(/status:\s*410/);
  });
  it("rejects webhook events without parsing or writing them", () => {
    const src = code("app/api/webhooks/automation-trigger/route.ts");
    expect(src).not.toMatch(/getSupabaseClient|\.json\(\)|\.from\(|\.insert\(|\.update\(/);
    expect(src).toMatch(/status:\s*410/);
  });
  it("does not enqueue custom automation logs from capture submissions", () => {
    const src = code("app/api/public/forms/[id]/submit/route.ts");
    expect(src).not.toMatch(/triggerSubscriberJoined|\.from\("automation_triggers"\)|\.from\("automation_logs"\)/);
    expect(src).toMatch(/sendLeadMagnetEmail\(/);
  });
  it("does not expose the automatic-deletion helper through its old route", () => {
    const src = code("app/api/admin/automations/auto-clean/run/route.ts");
    expect(src).not.toMatch(/runAutoClean|getSupabaseClient|\.delete\(/);
    expect(src).toMatch(/status:\s*410/);
  });
});
