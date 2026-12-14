import { describe, it, expect, vi, beforeEach } from "vitest";
import type { NextRequest } from "next/server";

const state = vi.hoisted(() => ({ filters: [] as Array<[string, unknown]>, missing: false }));
vi.mock("@/lib/with-workspace", () => ({
  withWorkspace: (handler: (args: unknown) => Promise<Response>) => () => handler({
    ctx: { workspaceId: "workspace" }, params: { id: "123e4567-e89b-42d3-a456-426614174000" }
  }),
}));
vi.mock("@/lib/supabase", () => ({
  getSupabaseClient: () => ({
    from: (table: string) => {
      const q = {
        select: () => q,
        eq: (key: string, value: unknown) => { state.filters.push([key, value]); return q; },
        lt: () => q, order: () => q, limit: () => q,
        maybeSingle: async () => ({ error: null, data: table === "campaigns" ? (state.missing ? null : { id: "campaign", delivery_attempt_id: "attempt" }) : { id: "job" } }),
        then: (resolve: (value: unknown) => void) => resolve({ error: null, data: [{ subscriber_id: "recipient" }], count: 1 }),
      };
      return q;
    },
  }),
}));
const { GET } = await import("../../../app/api/clients/[workspaceId]/campaigns/[id]/reconciliation/route");
const request = {} as NextRequest;
const route = { params: Promise.resolve({ workspaceId: "workspace", id: "123e4567-e89b-42d3-a456-426614174000" }) };
beforeEach(() => { state.filters = []; state.missing = false; });
describe("delivery reconciliation", () => {
  it("returns pending candidates scoped to the current attempt and workspace", async () => {
    const response = await GET(request, route);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ readOnly: true, total: 1 });
    expect(state.filters).toContainEqual(["delivery_attempt_id", "attempt"]);
    expect(state.filters).toContainEqual(["status", "pending"]);
    expect(state.filters.filter(([key]) => key === "workspace_id")).toHaveLength(3);
  });
  it("returns not found for a missing scoped campaign", async () => {
    state.missing = true;
    expect((await GET(request, route)).status).toBe(404);
  });
});
