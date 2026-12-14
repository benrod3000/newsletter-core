import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NextRequest } from "next/server";

const state = vi.hoisted(() => ({ count: 12345 as number | null, countError: false, filters: [] as Record<string, unknown>[], queryOptions: [] as unknown[] }));
vi.mock("@/lib/logger", () => ({ logError: vi.fn() }));
vi.mock("@/lib/audit-log", () => ({ audit: vi.fn(), AUDIT_ACTIONS: {} }));
vi.mock("@/lib/with-workspace", () => ({
  withWorkspace: (handler: (args: unknown) => unknown) => (req: NextRequest) => handler({
    req, ctx: { workspaceId: "workspace-a" }, db: {
      from: (table: string) => {
        const filters: Record<string, unknown> = {};
        const q = {
          select: (_columns: string, options?: unknown) => { if (options) state.queryOptions.push(options); return q; },
          eq: (key: string, value: unknown) => { filters[key] = value; return q; },
          gt: () => q, order: () => q, limit: () => q,
          then: (resolve: (value: unknown) => void) => {
            state.filters.push(filters);
            if (table === "widgets") resolve({ data: [{ id: "widget-a", created_at: "2026-01-01" }], error: null });
            else resolve({ count: state.count, error: state.countError ? { message: "unavailable" } : null });
          },
        }; return q;
      },
    },
  }),
}));
const { GET } = await import("../../../app/api/clients/[workspaceId]/widgets/route");
const req = {} as NextRequest;
const route = { params: Promise.resolve({ workspaceId: "workspace-a" }) };
beforeEach(() => { state.count = 12345; state.countError = false; state.filters = []; state.queryOptions = []; });
describe("capture form submission counts", () => {
  it("uses a scoped exact count instead of downloading capped rows", async () => {
    const res = await GET(req, route);
    expect(res.status).toBe(200);
    expect((await res.json()).widgets[0].submission_count).toBe(12345);
    expect(state.queryOptions).toContainEqual({ count: "exact", head: true });
    expect(state.filters).toContainEqual({ workspace_id: "workspace-a", widget_id: "widget-a" });
  });
  it("preserves a genuine zero", async () => {
    state.count = 0;
    expect((await (await GET(req, route)).json()).widgets[0].submission_count).toBe(0);
  });
  it("fails instead of reporting zero when the count is unavailable", async () => {
    state.count = null;
    expect((await GET(req, route)).status).toBe(503);
    state.countError = true;
    expect((await GET(req, route)).status).toBe(503);
  });
});
