import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const m = vi.hoisted(() => ({
  systemFrom: vi.fn(), scopedFrom: vi.fn(), session: vi.fn(), send: vi.fn(),
  sendLead: vi.fn(), membership: vi.fn(), scopedClient: vi.fn(),
}));
vi.mock("@/lib/supabase", () => ({ getSupabaseClient: () => ({ from: m.systemFrom }) }));
vi.mock("@/lib/client-context", () => ({ getClientContextFromJWT: () => m.session() }));
vi.mock("@/lib/db-token", () => ({ getWorkspaceScopedClient: (...args: unknown[]) => m.scopedClient(...args) }));
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logWarn: vi.fn() }));
vi.mock("@/lib/email-sender", () => ({ sendEmail: m.send }));
vi.mock("@/lib/email/lead-magnet", () => ({ sendLeadMagnetEmail: m.sendLead }));
vi.mock("@/lib/rate-limit", () => ({ rateLimit: async () => ({ allowed: true }) }));
vi.mock("@/lib/turnstile", () => ({ verifyTurnstileToken: async () => true }));
vi.mock("@/lib/client-ip", () => ({ getClientIp: () => "192.0.2.1" }));
vi.mock("@/lib/disposable-emails", () => ({ isDisposableEmail: () => false }));

import { GET as processGet, POST as processPost } from "../../../app/api/admin/automations/process/route";
import { GET as remind } from "../../../app/api/admin/automations/confirm-remind/run/route";
import { GET as clean } from "../../../app/api/admin/automations/auto-clean/run/route";
import { POST as webhook } from "../../../app/api/webhooks/automation-trigger/route";
import { GET as list, POST as create } from "../../../app/api/clients/[workspaceId]/automations/route";
import { POST as submit } from "../../../app/api/public/forms/[id]/submit/route";
import { isCronPath } from "../cron-paths";

const WS = "11111111-1111-4111-8111-111111111111";
const USER = "22222222-2222-4222-8222-222222222222";
const FORM = "33333333-3333-4333-8333-333333333333";
const SUB = "44444444-4444-4444-8444-444444444444";
const route = { params: Promise.resolve({ workspaceId: WS }) };

function chain(data: unknown) {
  const q = {
    select: vi.fn(), eq: vi.fn(), order: vi.fn(), range: vi.fn(),
    maybeSingle: vi.fn(async () => ({ data, error: null })),
    insert: vi.fn(async () => ({ error: null })),
  };
  q.select.mockReturnValue(q); q.eq.mockReturnValue(q); q.order.mockReturnValue(q);
  q.range.mockResolvedValue({ data, count: Array.isArray(data) ? data.length : 1, error: null });
  return q;
}

function cronRequest(token?: string) {
  return new NextRequest("https://mail.test/api/admin/automations/process", {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("CRON_SECRET", "fixture-secret");
  vi.stubEnv("AUTO_CLEAN_ENABLED", "true");
  m.session.mockReturnValue({ userId: USER, email: "owner@example.invalid", workspaceId: WS });
  m.membership.mockReturnValue({ id: USER, role: "owner", is_active: true, email: "owner@example.invalid" });
  m.systemFrom.mockImplementation((name: string) => {
    if (name === "workspace_users") return chain(m.membership());
    throw Error(`Unexpected system query: ${name}`);
  });
  m.scopedClient.mockReturnValue({ from: m.scopedFrom });
});
afterEach(() => vi.unstubAllEnvs());

describe("legacy automation release guard", () => {
  it.each([processGet, processPost, remind, clean])("denies unauthenticated and authorized execution without database or provider access", async (handler) => {
    expect((await handler(cronRequest())).status).toBe(401);
    expect((await handler(cronRequest("wrong"))).status).toBe(401);
    const res = await handler(cronRequest("fixture-secret"));
    expect(res.status).toBe(410);
    expect(await res.json()).toMatchObject({ execution_status: "paused" });
    expect(m.systemFrom).not.toHaveBeenCalled();
    expect(m.send).not.toHaveBeenCalled();
    expect(m.sendLead).not.toHaveBeenCalled();
  });

  it("does not accept external events with or without a configured webhook secret", async () => {
    for (const secret of [undefined, "fixture-webhook"]) {
      vi.stubEnv("WEBHOOK_SECRET", secret);
      const res = await webhook();
      expect(res.status).toBe(410);
      expect(await res.json()).toMatchObject({ execution_status: "paused" });
    }
    expect(m.systemFrom).not.toHaveBeenCalled();
  });

  it("removes every retired worker from the cron auth allowlist", () => {
    for (const path of ["/api/admin/automations/process", "/api/admin/automations/confirm-remind/run", "/api/admin/automations/auto-clean/run"])
      expect(isCronPath(path)).toBe(false);
    expect(isCronPath("/api/admin/campaigns/process")).toBe(true);
    expect(isCronPath("/api/admin/campaigns/recover")).toBe(true);
  });

  it("retains workspace authorization and refuses new triggers", async () => {
    const req = new NextRequest("https://mail.test/api/clients/workspace/automations", { method: "POST" });
    expect((await create(req, route)).status).toBe(410);
    expect(m.scopedFrom).not.toHaveBeenCalled();
    m.membership.mockReturnValue({ id: USER, role: "viewer", is_active: true });
    expect((await create(req, route)).status).toBe(403);
    m.session.mockReturnValue(null);
    expect((await create(req, route)).status).toBe(401);
    expect(m.scopedFrom).not.toHaveBeenCalled();
  });

  it("lists saved definitions with explicit paused execution, without modifying saved state", async () => {
    const saved = { id: "old-trigger", is_active: true, action_type: "send_email" };
    const q = chain([saved]);
    m.scopedFrom.mockReturnValue(q);
    const res = await list(new NextRequest("https://mail.test/api/clients/workspace/automations"), route);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ automations: [saved], total: 1, execution_status: "paused", creation_available: false });
    expect(q.eq).toHaveBeenCalledWith("workspace_id", WS);
    expect(q.insert).not.toHaveBeenCalled();
  });

  it("delivers a requested capture file without creating custom automation jobs", async () => {
    const widget = { id: FORM, workspace_id: WS, slug: "offer", list_id: null, download_url: "https://example.invalid/file.pdf", is_active: true, type: "lead_magnet", name: "Sample offer", collect_location: false, subscribe_to_list: false };
    const subscriber = { id: SUB, confirmed: true, suppressed: false, unsubscribe_token: "fixture-token", latitude: null, longitude: null };
    const submission = chain(null), event = chain(null);
    m.systemFrom.mockImplementation((table: string) => {
      switch (table) {
        case "widgets": return chain(widget);
        case "subscribers": return chain(subscriber);
        case "widget_submissions": return submission;
        case "widget_events": return event;
        case "clients": return chain({ sandbox_mode: false });
        default: throw Error(`Unexpected form query: ${table}`);
      }
    });
    m.sendLead.mockResolvedValue({ sent: true });
    const req = new NextRequest(`https://mail.test/api/public/forms/${FORM}/submit`, { method: "POST", body: JSON.stringify({ email: "sample@example.invalid" }), headers: { "content-type": "application/json" } });
    const res = await submit(req, { params: Promise.resolve({ id: FORM }) });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, email_sent: true, download_url: widget.download_url });
    expect(m.sendLead).toHaveBeenCalledTimes(1);
    expect(submission.insert).toHaveBeenCalledTimes(1);
    expect(event.insert).toHaveBeenCalledTimes(1);
    expect(m.systemFrom).not.toHaveBeenCalledWith("automation_triggers");
    expect(m.systemFrom).not.toHaveBeenCalledWith("automation_logs");
  });
});
