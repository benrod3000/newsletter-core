import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NextRequest } from "next/server";

const state = vi.hoisted(() => ({ from: vi.fn(), upsert: vi.fn(), select: vi.fn(), owned: [] as { id: string }[] }));
vi.mock("@/lib/with-workspace", () => ({
  withWorkspace: (handler: (args: unknown) => unknown) => (req: unknown, context: { params: Promise<unknown> }) =>
    context.params.then(params => handler({ req, params, ctx: { workspaceId: "11111111-1111-4111-8111-111111111111" }, db: { from: state.from } })),
}));
vi.mock("@/lib/logger", () => ({ logError: vi.fn() }));
vi.mock("@/lib/audit-log", () => ({ audit: vi.fn(), AUDIT_ACTIONS: {} }));

const WS = "11111111-1111-4111-8111-111111111111";
const LIST = "22222222-2222-4222-8222-222222222222";
const ids = Array.from({ length: 101 }, (_, i) => "33333333-3333-4333-8333-" + String(i).padStart(12, "0"));
const params = { params: Promise.resolve({ workspaceId: WS, id: LIST }) };

beforeEach(() => {
  vi.resetAllMocks();
  state.owned = ids.map(id => ({ id }));
  state.upsert.mockReturnValue({ select: state.select });
  state.from.mockImplementation((table: string) => {
    if (table === "subscriber_lists") return { select: () => ({ eq: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { id: LIST }, error: null }) }) }) }) };
    if (table === "subscribers") return { select: () => ({ eq: () => ({ in: async () => ({ data: state.owned, error: null }) }) }) };
    return { upsert: state.upsert };
  });
});

describe.each(["added", "tagged"] as const)("bulk %s counts", key => {
  async function invoke() {
    const POST = key === "added"
      ? (await import("../../../app/api/clients/[workspaceId]/subscriber-lists/[id]/members/route")).POST
      : (await import("../../../app/api/clients/[workspaceId]/subscribers/tags/bulk/route")).POST;
    const req = { json: async () => key === "added" ? { subscriber_ids: ids } : { subscriberIds: ids, tag: "Test" } } as unknown as NextRequest;
    return POST(req, params);
  }
  it("counts only returned inserted rows", async () => {
    state.select.mockResolvedValueOnce({ data: [{ subscriber_id: ids[0] }], error: null }).mockResolvedValueOnce({ data: [], error: null });
    const res = await invoke();
    expect(res.ok).toBe(true);
    expect((await res.json())[key]).toBe(1);
  });
  it("reports confirmed progress if a later batch fails", async () => {
    state.select.mockResolvedValueOnce({ data: [{ subscriber_id: ids[0] }], error: null }).mockResolvedValueOnce({ data: null, error: { message: "test failure" } });
    const res = await invoke();
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ [key]: 1, partial: true });
  });
  it("reports zero for all duplicates", async () => {
    state.select.mockResolvedValue({ data: [], error: null });
    const res = await invoke();
    expect(res.ok).toBe(true);
    expect((await res.json())[key]).toBe(0);
  });
});
