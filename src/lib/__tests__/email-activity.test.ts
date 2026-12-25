import { expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ eq: vi.fn(), rows: [] as { occurred_at: string }[] }));
vi.mock("@/lib/with-workspace", () => ({ withWorkspace: (handler: unknown) => handler }));
vi.mock("@/lib/logger", () => ({ logError: vi.fn() }));
vi.mock("@/lib/paginate", () => ({ fetchAllRows: async (query: (a: null, b: number) => unknown) => {
  query(null, 1000);
  return mocks.rows;
} }));
import { GET } from "../../../app/api/clients/[workspaceId]/analytics/heatmap/route";

async function run(params: string) {
  const chain = { select: () => chain, eq: mocks.eq.mockReturnThis(), order: () => chain, limit: () => chain };
  const handler = GET as unknown as (ctx: unknown) => Promise<Response>;
  return handler({ req: { url: "https://example.invalid/?" + params }, params: { workspaceId: "ws" }, db: { from: () => chain } });
}
it("defaults to opens and preserves empty responses", async () => {
  mocks.rows = [];
  expect(await (await run("")).json()).toMatchObject({ totalOpens: 0, bestHour: -1 });
  expect(mocks.eq).toHaveBeenCalledWith("event_type", "open");
});
it("uses the offset at each click across the LA spring transition", async () => {
  mocks.rows = ["2026-03-08T09:30:00Z","2026-03-08T10:30:00Z"].map(occurred_at => ({ occurred_at }));
  const data = await (await run("metric=click&timeZone=America/Los_Angeles")).json();
  expect(mocks.eq).toHaveBeenCalledWith("workspace_id", "ws");
  expect(mocks.eq).toHaveBeenCalledWith("event_type", "click");
  expect(mocks.eq).toHaveBeenCalledWith("channel", "email");
  expect(data.totalClicks).toBe(2);
  expect(data.matrix[0].counts.slice(1,4)).toEqual([1,0,1]);
});
it("rejects invalid metrics and time zones", async () => {
  expect((await run("metric=other")).status).toBe(400);
  expect((await run("timeZone=unknown/zone")).status).toBe(400);
});
