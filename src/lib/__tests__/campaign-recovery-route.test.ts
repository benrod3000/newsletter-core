import { deliveryConfigFingerprint } from "../delivery-config-fingerprint";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NextRequest } from "next/server";

const state = vi.hoisted(() => ({
  provider: "sandbox", latest: "new-job", updated: "2026-01-01T00:00:00Z",
  scan: vi.fn(), report: vi.fn(),
  writes: 0, drain: vi.fn(), filters: [] as string[],
}));
vi.mock("@/lib/logger", () => ({ logError: state.report, logWarn: vi.fn() }));
vi.mock("@/lib/cron-auth", () => ({ requireCronSecret: () => null }));
vi.mock("@/lib/send-queue", () => ({ drainCampaignJob: state.drain }));
vi.mock("@/lib/email/dispatcher", () => ({ buildDispatcherConfig: () => ({ provider: state.provider, credentials: {} }) }));
vi.mock("@/lib/geo-utils", () => ({ getApiBaseUrl: () => "https://example.invalid" }));
vi.mock("@/lib/supabase", () => ({
  getSupabaseClient: () => ({
    from: (table: string) => {
      if (table === "campaign_job_recipients") {
        const scan = {
          select: (_: string, options: unknown) => { expect(options).toEqual({ head: true, count: "exact" }); return scan; },
          eq: (field: string, value: string) => { expect([field, value]).toEqual(["status", "pending"]); return scan; },
          lt: (field: string, cutoff: string) => {
            expect(field).toBe("dispatch_started_at");
            expect(Date.now() - Date.parse(cutoff)).toBeCloseTo(900000, -3);
            return scan;
          },
          abortSignal: state.scan,
        };
        return scan;
      }
      let selection = "", write = false;
      const filters: Record<string, unknown> = {};
      const q = {
        select: (s: string) => { selection = s; return q; },
        eq: (k: string, v: unknown) => { filters[k] = v; return q; },
        lt: () => q, order: () => q, limit: () => q,
        update: () => { write = true; return q; },
        maybeSingle: async () => ({
          error: null,
          data: table === "campaign_jobs" ? { id: state.latest }
            : table === "clients" ? { sandbox_mode: true }
            : { id: "campaign", workspace_id: "workspace", status: "sending", updated_at: state.updated, last_sent_at: "2025-12-31T00:00:00Z", delivery_attempt_id: "attempt" },
        }),
        then: (resolve: (v: unknown) => void) => {
          if (write) {
            state.filters.push(...Object.keys(filters));
            if (filters.updated_at === state.updated) state.writes++;
            resolve({ data: null, error: null });
          } else {
            resolve({ error: null, data: table === "campaign_jobs" && selection.includes("channel")
              ? [{ id: "old-job", campaign_id: "campaign", workspace_id: "workspace", started_at: "2026-01-01T00:00:00Z", channel: "email", delivery_attempt_id: "attempt", delivery_snapshot: { subject: "Original", message: "Original body", messageHtml: "", messageCss: "", baseUrl: "https://example.invalid", fromEmail: "sender@example.invalid", fromName: "Test", provider: "sandbox", sandbox: true, configFingerprint: deliveryConfigFingerprint({ provider: "sandbox", sandbox: true, credentials: {} }) } }] : [] });
          }
        },
      };
      return q;
    },
  }),
}));

const { GET } = await import("../../../app/api/admin/campaigns/recover/route");
const request = {} as NextRequest;
beforeEach(() => {
  state.provider = "sandbox";
  state.latest = "new-job";
  state.updated = "2026-01-01T00:00:00Z";
  state.writes = 0;
  state.filters = [];
  state.drain.mockReset();
  state.report.mockReset();
  state.scan.mockReset().mockResolvedValue({ count: 0, error: null });
});

describe("campaign recovery route", () => {
  it("reports only the aggregate even above the drain limit", async () => {
    state.scan.mockResolvedValue({ count: 8, error: null });
    expect((await (await GET(request)).json()).data.pendingReview).toBe(8);
    expect(state.report.mock.calls).toEqual([[new Error("Stale dispatches require provider review"),
      { scope: "recover.deliveryReview", count: 8 }]]);
    expect(state.drain).not.toHaveBeenCalled();
  });
  it.each(["missing", "error", "timeout"])("keeps recovering when the count is %s", async mode => {
    if (mode === "timeout") state.scan.mockRejectedValue(new Error("private"));
    else state.scan.mockResolvedValue(mode === "missing" ? { count: null } : { count: 0, error: "private" });
    state.latest = "old-job";
    state.drain.mockResolvedValue({ sentCount: 1, remaining: 0, failedCount: 0 });
    expect((await (await GET(request)).json()).data.pendingReview).toBeNull();
    expect(state.report.mock.calls).toEqual([[new Error("Delivery review count unavailable"),
      { scope: "recover.deliveryReview" }]]);
    expect(state.drain).toHaveBeenCalledOnce();
  });
  it("never drains a superseded job", async () => {
    expect((await (await GET(request)).json()).data.pendingReview).toBe(0);
    expect(state.report).not.toHaveBeenCalled();
    expect(state.drain).not.toHaveBeenCalled();
  });
  it("holds recovery after provider changes", async () => {
    state.latest = "old-job";
    state.provider = "resend";
    expect((await GET(request)).status).toBe(200);
    expect(state.drain).not.toHaveBeenCalled();
  });
  it("guards synchronization when campaign changes during recovery", async () => {
    state.latest = "old-job";
    state.drain.mockImplementation(async () => {
      state.updated = "2026-01-02T00:00:00Z";
      return { sentCount: 1, failedCount: 0, remaining: 0 };
    });
    expect((await GET(request)).status).toBe(200);
    expect(state.drain).toHaveBeenCalledOnce();
    expect(state.drain).toHaveBeenCalledWith(expect.objectContaining({ subject: "Original", message: "Original body" }));
    expect(state.filters).toContain("updated_at");
    expect(state.writes).toBe(0);
  });
});
