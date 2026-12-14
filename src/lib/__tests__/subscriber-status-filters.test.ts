import { describe, it, expect, vi, beforeEach } from "vitest";
import type { NextRequest } from "next/server";

const { query, nearby } = vi.hoisted(() => ({
  query: { select: vi.fn(), eq: vi.fn(), order: vi.fn(), range: vi.fn() },
  nearby: vi.fn(),
}));
vi.mock("@/lib/with-workspace", () => ({
  withWorkspace: (handler: (args: unknown) => Promise<Response>) =>
    (req: NextRequest) => handler({ req, ctx: { workspaceId: "workspace" }, db: { from: () => query } }),
}));
vi.mock("@/lib/geo-areas", () => ({
  parseGeoAreas: (params: URLSearchParams) => params.has("geo") ? [{}] : [],
  fetchSubscribersInAreas: nearby,
}));
const { GET } = await import("../../../app/api/clients/[workspaceId]/subscribers/route");
const rows = [
  { id: "confirmed", confirmed: true, suppressed: false },
  { id: "pending", confirmed: false, suppressed: false },
  { id: "unsubscribed", confirmed: true, suppressed: true, suppressed_reason: "unsubscribe" },
  { id: "bounce", confirmed: false, suppressed: true, suppressed_reason: "bounce" },
];
beforeEach(() => {
  vi.clearAllMocks();
  query.select.mockReturnValue(query);
  query.eq.mockReturnValue(query);
  query.order.mockReturnValue(query);
  query.range.mockImplementation(async () => {
    const matches = rows.filter(row => query.eq.mock.calls.every(([key, value]) =>
      key === "workspace_id" || row[key as keyof typeof row] === value));
    return { data: matches, count: matches.length, error: null };
  });
  nearby.mockResolvedValue(rows);
});
describe("subscriber status filters", () => {
  it.each([
    ["confirmed", ["confirmed"]],
    ["pending", ["pending"]],
    ["unsubscribed", ["unsubscribed"]],
    ["suppressed", ["unsubscribed", "bounce"]],
  ] as const)("matches %s consistently across geographic and standard lists", async (status, expected) => {
    for (const geo of [false, true]) {
      query.eq.mockClear();
      const req = { url: "https://example.test/subscribers?status=" + status + (geo ? "&geo=1" : "") } as NextRequest;
      const res = await GET(req, { params: Promise.resolve({ workspaceId: "workspace" }) });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.subscribers.map((row: { id: string }) => row.id)).toEqual(expected);
      expect(body.total).toBe(expected.length);
    }
  });
});
