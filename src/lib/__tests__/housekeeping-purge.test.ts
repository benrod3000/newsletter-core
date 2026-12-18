import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { NextRequest } from "next/server";

const { adminContext, database } = vi.hoisted(() => ({
  adminContext: vi.fn(), database: vi.fn(() => { throw new Error("Unexpected database access"); }),
}));
vi.mock("@/lib/admin-context", () => ({ getAdminContextFromHeaders: adminContext }));
vi.mock("@/lib/supabase", () => ({ getSupabaseClient: database }));
const { POST } = await import("../../../app/api/admin/housekeeping/route");

beforeEach(() => { vi.clearAllMocks(); });
const makeRequest = (payload: object) => ({
  headers: new Headers(),
  json: vi.fn(async () => payload),
}) as unknown as NextRequest;

describe("paused housekeeping", () => {
  it("rejects unauthenticated requests before database access", async () => {
    adminContext.mockReturnValue(null);
    expect((await POST(makeRequest({ action: "purge_unconfirmed" }))).status).toBe(401);
    expect(database).not.toHaveBeenCalled();
  });
  it("rejects non-owner requests before database access", async () => {
    adminContext.mockReturnValue({ role: "admin" });
    expect((await POST(makeRequest({ action: "purge_inactive" }))).status).toBe(403);
    expect(database).not.toHaveBeenCalled();
  });
  it.each(["purge_unconfirmed", "purge_suppressed", "purge_inactive"])(
    "refuses both preview and deletion for %s without touching the database", async (action) => {
      adminContext.mockReturnValue({ role: "owner", clientId: null });
      for (const dryRun of [true, false]) {
        const req = makeRequest({ action, dryRun });
        const result = await POST(req);
        expect(result.status).toBe(410);
        expect(await result.json()).toMatchObject({ error: expect.stringContaining("paused") });
        expect(req.json).not.toHaveBeenCalled();
      }
      expect(database).not.toHaveBeenCalled();
    }
  );
  it("removes misleading deletion controls from the owner panel", () => {
    const panel = readFileSync(join(process.cwd(), "app/admin/HousekeepingPanel.tsx"), "utf8");
    expect(panel).toContain("List cleanup paused");
    expect(panel).not.toContain("<button");
    expect(panel).not.toContain("/api/admin/housekeeping");
  });
});
