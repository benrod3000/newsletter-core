import { describe, expect, it, vi } from "vitest";
import type { NextRequest } from "next/server";

const { from, rpc } = vi.hoisted(() => ({ from: vi.fn(), rpc: vi.fn() }));
vi.mock("@/lib/with-workspace", () => ({
  withWorkspace: (handler: (args: unknown) => unknown) =>
    (req: NextRequest) => handler({ req, ctx: { workspaceId: "workspace-a" }, db: { from } }),
}));
vi.mock("@/lib/supabase", () => ({ getSupabaseClient: () => ({ from, rpc }) }));
vi.mock("@/lib/logger", () => ({ logError: vi.fn() }));
vi.mock("@/lib/audit-log", () => ({ audit: vi.fn(), logAudit: vi.fn(), extractRequestMeta: vi.fn(), AUDIT_ACTIONS: {} }));

const { GET: list } = await import("../../../app/api/clients/[workspaceId]/subscribers/route");
const { GET: exportCsv } = await import("../../../app/api/clients/[workspaceId]/subscribers/export/route");
const { GET: summary } = await import("../../../app/api/clients/[workspaceId]/subscribers/geo-summary/route");
describe("invalid geographic selection", () => {
  it.each([list, exportCsv, summary])("rejects malformed selection before reading contacts", async (handler) => {
    from.mockClear(); rpc.mockClear();
    const req = { url: "https://example.test/api?areas=invalid" } as NextRequest;
    const res = await handler(req, { params: Promise.resolve({ workspaceId: "workspace-a" }) });
    expect(res.status).toBe(400);
    expect(from).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
  });
});
