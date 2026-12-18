import { describe, it, expect } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isCronPath } from "../cron-paths";

/**
 * The old reminder/expiry algorithm was removed because its send and deletion
 * checks were not atomic. These structural assertions now defend the hold,
 * and legacy-automation-release-guard.test.ts exercises the actual HTTP route.
 *
 * Requirements before replacement: prove request-derived confirmation URLs,
 * provider outcomes and bounded selection; revalidate eligibility immediately,
 * fence duplicate/uncertain sends, preserve suppression, verify every write and
 * never hard-delete from stale selected IDs. The old tests are in Git history.
 */
const ROOT = process.cwd();
const ROUTE = "app/api/admin/automations/confirm-remind/run/route.ts";
const MODULE = "src/lib/automations/confirm-remind.ts";

function code() {
  return readFileSync(join(ROOT, ROUTE), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
}

describe("confirmation reminder and expiry hold", () => {
  it("does not retain the old unsafe worker", () => {
    expect(existsSync(join(ROOT, MODULE))).toBe(false);
  });
  it("does not import any database or provider delivery capability", () => {
    expect(code()).not.toMatch(/getSupabaseClient|sendConfirmationEmail|runConfirmRemind|sendEmail|\.delete\(/);
  });
  it("has no scheduled processing or Basic Auth exemption", () => {
    const config = JSON.parse(readFileSync(join(ROOT, "vercel.json"), "utf8"));
    const path = "/api/admin/automations/confirm-remind/run";
    expect(config.crons.map((entry: { path: string }) => entry.path)).not.toContain(path);
    expect(isCronPath(path)).toBe(false);
  });
  it("keeps the authorization check and explicit retired response", () => {
    expect(code()).toMatch(/requireCronSecret\(req\)/);
    expect(code()).toMatch(/status:\s*410/);
  });
});
