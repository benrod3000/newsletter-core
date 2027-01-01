import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const state = vi.hoisted(() => ({
  owner: true, counts: [] as (number | null)[], scopes: [] as string[], filters: [] as string[],
}));
vi.mock("@/lib/logger", () => ({ logError: vi.fn() }));
vi.mock("@/lib/with-workspace", () => ({
  withWorkspace: (handler: (args: unknown) => unknown, options: { minRole: string }) =>
    (req: NextRequest) => {
      if (!state.owner && options.minRole === "owner") return new Response(null, { status: 403 });
      return handler({ req, ctx: { workspaceId: "a" } });
    },
}));
vi.mock("@/lib/supabase", () => ({
  getSupabaseClient: () => ({
    from: (table: string) => {
      expect(table).toBe("widget_submissions");
      const q = {
        count: state.counts.shift(), error: null,
        select: (field: string, options: unknown) => {
          expect(field).toBe("id");
          expect(options).toEqual({ count: "exact", head: true });
          return q;
        },
        eq: (name: string, value: string) => { state.scopes.push(name + "=" + value); return q; },
        lt: (name: string, value: string) => { state.filters.push(name + "<" + value); return q; },
        is: (name: string, value: null) => { state.filters.push(name + "=" + value); return q; },
        or: (filter: string) => { state.filters.push(filter); return q; },
      };
      return q;
    },
  }),
}));
import { GET } from "../../../app/api/clients/[workspaceId]/widgets/retention/route";
const preview = (query = "days=90") => GET(new NextRequest("https://example.invalid/?" + query),
  { params: Promise.resolve({ workspaceId: "a" }) });

describe("Capture Form retention preview", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-01T12:00:00Z"));
    state.owner = true;
    state.scopes = [];
    state.filters = [];
    state.counts = [12, 4, 11, 7, 3, 2];
  });
  afterEach(() => { vi.useRealTimers(); });
  it("counts only the current workspace, with a strict UTC cutoff and separate missing dates", async () => {
    const res = await preview("days=90&workspaceId=b");
    expect(res.headers.get("Cache-Control")).toContain("no-store");
    expect(await res.json()).toEqual({ days: 90, cutoff: "2026-01-01T12:00:00.000Z",
      total: 12, detached: 4, network: 11, browser: 7, location: 3, undated: 2 });
    expect(state.scopes).toEqual(Array(6).fill("workspace_id=a"));
    expect(state.filters.filter(x => x.startsWith("created_at<"))).toEqual(Array(5).fill("created_at<2026-01-01T12:00:00.000Z"));
    expect(state.filters).toContain("subscriber_id=null");
    expect(state.filters).toContain("created_at=null");
  });
  it("rejects nonowners before reading counts", async () => {
    state.owner = false;
    expect((await preview()).status).toBe(403);
    expect(state.scopes).toEqual([]);
  });
  it.each(["", "days=0", "days=90&days=30", "days=90x"])("rejects invalid parameters %s", async query => {
    expect((await preview(query)).status).toBe(400);
    expect(state.scopes).toEqual([]);
  });
  it("never reports unavailable counts as zero", async () => {
    state.counts[2] = null;
    expect((await preview()).status).toBe(503);
  });
  it("returns an empty preview for genuine zero counts", async () => {
    state.counts = [0, 0, 0, 0, 0, 1];
    expect(await (await preview("days=365")).json()).toMatchObject({ total: 0, undated: 1 });
  });
});
