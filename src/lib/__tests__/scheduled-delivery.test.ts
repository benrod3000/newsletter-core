import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { reconcileAttemptOutcome } from "../campaign-lifecycle";

const m = vi.hoisted(() => ({ from: vi.fn(), send: vi.fn(), log: vi.fn() }));
vi.mock("@/lib/supabase", () => ({ getSupabaseClient: () => ({ from: m.from }) }));
vi.mock("@/lib/send-campaign", () => ({ sendCampaignBlast: m.send }));
vi.mock("@/lib/cron-auth", () => ({ requireCronSecret: () => null }));
vi.mock("@/lib/geo-utils", () => ({ getApiBaseUrl: () => "https://mail.test", parseGeoFilter: () => ({}) }));
vi.mock("@/lib/logger", () => ({ logError: m.log }));
import { GET } from "../../../app/api/admin/campaigns/process/route";

const candidate = { id: "campaign", workspace_id: "workspace", updated_at: "2026-12-16T00:00:00Z", scheduled_for: "2026-12-16T01:00:00Z" };
const claimed = { id: candidate.id, workspace_id: candidate.workspace_id, subject: "Claimed revision", plain_text: "Body", audience: "confirmed", geo_filter: null, editor_html: null, editor_css: null };
function builder(result: unknown) {
  const b = { select: vi.fn(), eq: vi.fn(), lte: vi.fn(), update: vi.fn(), maybeSingle: vi.fn(async () => result), then: (resolve: (v: unknown) => unknown) => Promise.resolve(result).then(resolve) };
  b.select.mockReturnValue(b); b.eq.mockReturnValue(b); b.lte.mockReturnValue(b); b.update.mockReturnValue(b);
  return b;
}
const req = () => new NextRequest("https://mail.test/api/admin/campaigns/process");

beforeEach(() => { vi.resetAllMocks(); });
describe("scheduled delivery", () => {
  it("claims the exact due revision and propagates its attempt ID into the partial delivery", async () => {
    const due = builder({ data: [candidate], error: null });
    const claim = builder({ data: claimed, error: null });
    const sync = builder({ data: { id: candidate.id }, error: null });
    m.from.mockReturnValueOnce(due).mockReturnValueOnce(claim).mockReturnValueOnce(sync);
    m.send.mockResolvedValue({ sentCount: 1, failedCount: 0, remaining: 2 });
    const response = await GET(req());
    expect(response.status).toBe(200);
    expect(claim.eq).toHaveBeenCalledWith("updated_at", candidate.updated_at);
    expect(claim.eq).toHaveBeenCalledWith("scheduled_for", candidate.scheduled_for);
    expect(claim.eq).toHaveBeenCalledWith("workspace_id", candidate.workspace_id);
    expect(claim.lte).toHaveBeenCalledWith("scheduled_for", expect.any(String));
    const attempt = claim.update.mock.calls[0][0].delivery_attempt_id;
    expect(attempt).toEqual(expect.any(String));
    expect(m.send).toHaveBeenCalledWith(expect.objectContaining({ attemptId: attempt, subject: claimed.subject }));
    expect(sync.eq).toHaveBeenCalledWith("delivery_attempt_id", attempt);
    expect(sync.update).toHaveBeenCalledWith(expect.objectContaining({ status: "sending" }));
  });
  it("never sends when a concurrent cancel or reschedule defeats the conditional claim", async () => {
    m.from.mockReturnValueOnce(builder({ data: [candidate], error: null })).mockReturnValueOnce(builder({ data: null, error: null }));
    const response = await GET(req());
    expect(await response.json()).toMatchObject({ processed: 0, sent: 0, failures: 0 });
    expect(m.send).not.toHaveBeenCalled();
  });
  it("reports an outcome persistence failure without retrying the send", async () => {
    m.from.mockReturnValueOnce(builder({ data: [candidate], error: null })).mockReturnValueOnce(builder({ data: claimed, error: null })).mockReturnValueOnce(builder({ data: null, error: { message: "write failed" } }));
    m.send.mockResolvedValue({ sentCount: 1, failedCount: 0, remaining: 0 });
    const response = await GET(req());
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ ok: false, failures: 1 });
    expect(m.send).toHaveBeenCalledTimes(1);
  });
});
describe("stale attempt reconciliation", () => {
  const terminal = { delivery_attempt_id: "attempt", status: "complete", sent_so_far: 3 };
  it("holds absent, legacy, mismatched and unfinished jobs", () => {
    expect(reconcileAttemptOutcome("attempt", null)).toBeNull();
    expect(reconcileAttemptOutcome(null, terminal)).toBeNull();
    expect(reconcileAttemptOutcome("attempt", { ...terminal, delivery_attempt_id: null })).toBeNull();
    expect(reconcileAttemptOutcome("other", terminal)).toBeNull();
    expect(reconcileAttemptOutcome("attempt", { ...terminal, status: "sending" })).toBeNull();
    expect(reconcileAttemptOutcome("attempt", { ...terminal, sent_so_far: null })).toBeNull();
  });
  it("reconciles only a matching known terminal result", () => {
    expect(reconcileAttemptOutcome("attempt", terminal)).toMatchObject({ status: "sent", sent_count: 3 });
  });
});
