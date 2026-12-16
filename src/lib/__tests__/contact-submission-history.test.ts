import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NextRequest } from "next/server";

const state = vi.hoisted(() => ({
  role: "owner", minimumRole: "", found: true, failed: false,
  selected: "", filters: {} as Record<string, unknown>, limit: 0, reads: 0,
}));
vi.mock("@/lib/logger", () => ({ logError: vi.fn() }));
vi.mock("@/lib/with-workspace", () => ({
  withWorkspace: (handler: (args: unknown) => unknown, options: { minRole: string }) => {
    state.minimumRole = options.minRole;
    return async (_req: NextRequest, route: { params: Promise<unknown> }) => handler({
      params: await route.params, ctx: { workspaceId: "workspace-a", role: state.role },
      db: { from: () => {
        const q = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: state.found ? { id: "contact" } : null, error: null }) };
        return q;
      } },
    });
  },
}));
vi.mock("@/lib/supabase", () => ({
  getSupabaseClient: () => ({
    from: (table: string) => {
      expect(table).toBe("widget_submissions");
      state.reads++;
      const q = {
        select: (columns: string) => { state.selected = columns; return q; },
        eq: (key: string, value: unknown) => { state.filters[key] = value; return q; },
        order: () => q,
        limit: async (n: number) => {
          state.limit = n;
          return state.failed ? { data: null, error: { message: "failed" } } : {
            error: null, data: Array.from({ length: 11 }, (_, i) => ({
              id: String(i), ...(state.selected.split(",").includes("ip_address") ? { ip_address: "203.0.113.42" } : {}),
            })),
          };
        },
      };
      return q;
    },
  }),
}));
const { GET } = await import("../../../app/api/clients/[workspaceId]/subscribers/[id]/submissions/route");
const id = "12345678-1234-4234-8234-123456789abc";
const call = () => GET({} as NextRequest, { params: Promise.resolve({ workspaceId: "workspace-a", id }) });
beforeEach(() => {
  state.role = "owner"; state.found = true; state.failed = false;
  state.selected = ""; state.filters = {}; state.limit = 0; state.reads = 0;
});
describe("contact submission history", () => {
  it("requires editor access, scopes the privileged read and bounds the result", async () => {
    const res = await call();
    expect(state.minimumRole).toBe("editor");
    expect(state.filters).toEqual({ workspace_id: "workspace-a", subscriber_id: id });
    expect(state.limit).toBe(11);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    const body = await res.json();
    expect(body.submissions).toHaveLength(10);
    expect(body.has_more).toBe(true);
    expect(body.includes_ip).toBe(true);
  });
  it("does not select or return raw IP for an editor", async () => {
    state.role = "editor";
    const body = await (await call()).json();
    expect(state.selected.split(",")).not.toContain("ip_address");
    expect(body.includes_ip).toBe(false);
    expect(body.submissions[0]).not.toHaveProperty("ip_address");
  });
  it("does not perform the privileged read for an unknown contact", async () => {
    state.found = false;
    expect((await call()).status).toBe(404);
    expect(state.reads).toBe(0);
  });
  it("reports a failed read instead of empty history", async () => {
    state.failed = true;
    expect((await call()).status).toBe(503);
  });
});
