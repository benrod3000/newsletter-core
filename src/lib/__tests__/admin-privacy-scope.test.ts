import { describe, it, expect, vi, beforeEach } from "vitest";
import type { NextRequest } from "next/server";
const { context, db } = vi.hoisted(() => ({ context: vi.fn(), db: vi.fn() }));
vi.mock("@/lib/admin-context", () => ({ getAdminContextFromHeaders: context }));
vi.mock("@/lib/supabase", () => ({ getSupabaseClient: db }));
import { GET, DELETE } from "../../../app/api/admin/subscribers/[id]/route";
const req = { headers: new Headers() } as NextRequest;
const params = { params: Promise.resolve({ id: "11111111-1111-4111-8111-111111111111" }) };
beforeEach(() => vi.clearAllMocks());
describe("legacy admin privacy authorization", () => {
  it.each(["editor", "viewer"])("rejects unscoped %s before any database access", async role => {
    context.mockReturnValue({ username: "test", role, clientId: null });
    expect((await GET(req, params)).status).toBe(403);
    expect((await DELETE(req, params)).status).toBe(403);
    expect(db).not.toHaveBeenCalled();
  });
  it("rejects unauthenticated requests before database access", async () => {
    context.mockReturnValue(null);
    expect((await GET(req, params)).status).toBe(401);
    expect((await DELETE(req, params)).status).toBe(401);
    expect(db).not.toHaveBeenCalled();
  });
  it("rejects erasure by a scoped viewer", async () => {
    context.mockReturnValue({ username: "test", role: "viewer", clientId: "workspace" });
    expect((await DELETE(req, params)).status).toBe(403);
    expect(db).not.toHaveBeenCalled();
  });
});
