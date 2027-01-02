import { describe, it, expect, vi, beforeEach } from "vitest";
import { newCapturePermission, MARKETING_NOTICE, ANALYTICS_NOTICE } from "../capture-permission";
import { NextRequest } from "next/server";
import { POST } from "../../../app/api/public/forms/[id]/submit/route";

const mocks = vi.hoisted(() => ({ sms: vi.fn(), from: vi.fn(), deliver: vi.fn() }));
vi.mock("@/lib/features", () => ({ smsEnabled: mocks.sms }));
vi.mock("@/lib/supabase", () => ({ getSupabaseClient: () => ({ from: mocks.from }) }));
vi.mock("@/lib/rate-limit", () => ({ rateLimit: async () => ({ allowed: true }) }));
vi.mock("@/lib/disposable-emails", () => ({ isDisposableEmail: () => false }));
vi.mock("@/lib/email/lead-magnet", () => ({ sendLeadMagnetEmail: mocks.deliver }));
vi.mock("@/lib/geo-utils", () => ({ getApiBaseUrl: () => "https://test.invalid" }));

const version = "capture-analytics-v1";

describe("new Capture Form contacts", () => {
  it("keeps email permission separate from a strict tracking opt-in", () => {
    for (const choice of [undefined, null, false, "true", 1, {}]) {
      expect(newCapturePermission(true, choice, version)).toMatchObject({
        consent_email_marketing: true, consent_analytics_tracking: false, consent_text: MARKETING_NOTICE,
      });
    }
  });
  it("records versioned choices together with the displayed wording", () => {
    expect(newCapturePermission(true, true, version)).toEqual({
      consent_email_marketing: true, consent_analytics_tracking: true,
      consent_text: MARKETING_NOTICE + " " + ANALYTICS_NOTICE, consent_version: version,
    });
  });
  it("does not take tracking permission on a one-time form or older client", () => {
    expect(newCapturePermission(false, true, version)).toMatchObject({
      consent_email_marketing: false, consent_analytics_tracking: false,
    });
    expect(newCapturePermission(true, true, undefined).consent_analytics_tracking).toBe(false);
    expect(newCapturePermission(true, true, "other").consent_analytics_tracking).toBe(false);
  });
});

const id = "00000000-0000-4000-8000-000000000001";
const widget = {
  id, workspace_id: "workspace", slug: "sample", is_active: true, collect_location: false,
  subscribe_to_list: true, type: "lead_magnet", download_url: "https://test.invalid/file",
};
const saved = { id: "contact", suppressed: false, unsubscribe_token: "example", latitude: 1, longitude: 1 };
function mockData(existing: boolean, permission: boolean, race = false, failure = "", contact = {}, type = "lead_magnet") {
  const writes = vi.fn();
  const keys = new Set<string>();
  let member = false;
  let failNext = failure;
  const insert = vi.fn();
  const update = vi.fn();
  let first = true;
  mocks.from.mockImplementation((table: string) => {
    const filters = new Map<string, unknown>();
    let columns = "";
    let key = "";
    const query = {
      select: (select: string) => { columns = select; return query; },
      eq: (column: string, value: string) => { filters.set(column, value); if (column === "id") key = value; return query; },
      insert: (payload: object) => {
        writes(table);
        if (table === failNext) {
          failNext = "";
          return { error: { code: "write_failure" } };
        }
        if (table === "subscriber_list_memberships") member = true;
        if (table === "widget_submissions" && "id" in payload) {
          const uid = String(payload.id);
          if (keys.has(uid)) return { error: { code: "23505" } };
          keys.add(uid);
        }
        if (table !== "subscribers") return { error: null };
        insert(payload);
        return query;
      },
      update: table === "widget_submissions" ? () => query : update,
      single: async () => race ? { error: { code: "23505" } } : { data: saved },
      maybeSingle: async () => {
        if (table === "widget_submissions") return { data: keys.has(key) ? { id: key } : null };
        if (table === "subscriber_list_memberships") return { data: member ? { id: 1 } : null };
        if (table === "widgets") return { data: { ...widget, type, fields: { phone: { required: true } }, list_id: "list" } };
        if (table === "clients") {
          if (failure === "workspace-missing") return { data: null };
          if (failure === "workspace-error") return { data: null, error: { message: "read failed" } };
          return { data: { sandbox_mode: failure === "workspace-unknown" ? null : failure === "sandbox" } };
        }
        if (columns === "consent_analytics_tracking") {
          if (failure === "lookup") return { data: null, error: { code: "lookup_failure" } };
          if (failure === "late_opt_out" && filters.get("suppressed") === false) return { data: null };
          if (failure === "changed_address" && filters.get("email") === "sample@example.test") return { data: null };
          return { data: { consent_analytics_tracking: permission } };
        }
        const found = existing || !first;
        first = false;
        return { data: found ? { ...saved, ...contact } : null };
      },
    };
    return query;
  });
  return { insert, update, writes };
}
function submit(analytics: unknown, displayed = true, attempt_id?: string, extra = {}) {
  return POST(new NextRequest("https://test.invalid/api/public/forms/" + id + "/submit", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...extra, attempt_id, email: "sample@example.test", permission_version: version,
      displayed_subscription: displayed, analytics_consent: analytics }),
  }), { params: Promise.resolve({ id }) });
}
describe("Capture Form submission permissions", () => {
  beforeEach(() => {
    vi.stubEnv("JWT_SECRET", "disposable-signature-fixture");
    mocks.sms.mockReturnValue(false);
    mocks.from.mockReset();
    mocks.deliver.mockReset().mockResolvedValue({ sent: true });
  });
  const optIn = { phone: "+12135550127", sms_consent: true, sms_notice: "sms-checkbox-v1" };
  it("does not accept stale text signups while disabled", async () => {
    const db = mockData(false, false, false, "", {}, "sms_list");
    expect((await submit(false, true, id, optIn)).status).toBe(503);
    expect(db.insert).not.toHaveBeenCalled();
    expect(mocks.deliver).not.toHaveBeenCalled();
  });
  it("keeps phone collection independent of SMS when disabled", async () => {
    const db = mockData(false, false);
    expect((await submit(false, true, id, optIn)).status).toBe(400);
    expect((await submit(false, true, id, { phone: optIn.phone })).status).toBe(200);
    expect(db.insert).toHaveBeenCalledWith(expect.objectContaining({
      phone_number: optIn.phone, sms_consent: false, sms_consented_at: null,
    }));
  });
  it("requires a usable phone and an explicit notice for new grants", async () => {
    mocks.sms.mockReturnValue(true);
    const db = mockData(false, false);
    for (const invalid of [{ phone: "" }, { phone: "bad" }, { sms_notice: undefined }]) {
      expect((await submit(false, true, id, { ...optIn, ...invalid })).status).toBe(400);
    }
    expect(db.insert).not.toHaveBeenCalled();
    expect((await submit(false, true, id, optIn)).status).toBe(200);
    expect(db.insert).toHaveBeenCalledWith(expect.objectContaining({
      phone_number: optIn.phone, sms_consent: true, sms_consented_at: expect.any(String),
    }));
  });
  it.each([
    [true, "+12135550128", false],
    [false, "+12135550128", false],
    [true, optIn.phone, false],
    [true, null, true],
  ] as const)("preserves existing phone and consent, including concurrent creation (%s, %s, %s)",
    async (existing, phone_number, sms_consent) => {
      mocks.sms.mockReturnValue(true);
      const db = mockData(existing, false, !existing, "", { phone_number, sms_consent });
      expect((await submit(false, true, id, optIn)).status).toBe(200);
      expect(db.update).not.toHaveBeenCalled();
    });
  it.each(["subscriber_list_memberships", "widget_submissions"])(
    "stops before delivery and conversion on a failed %s write", async table => {
      const db = mockData(true, true, false, table);
      const res = await submit(true, true, id);
      expect(res.status).toBe(503);
      expect(await res.json()).not.toHaveProperty("download_url");
      expect(mocks.deliver).not.toHaveBeenCalled();
      expect(db.writes).not.toHaveBeenCalledWith("widget_events");
      if (table === "subscriber_list_memberships") {
        expect(db.writes).not.toHaveBeenCalledWith("widget_submissions");
      }
    });
  it.each(["late_opt_out", "changed_address", "lookup"])(
    "keeps the response but skips delivery after %s", async failure => {
      const db = mockData(true, true, false, failure);
      const response = await submit(true, true, id);
      expect(await response.json()).toMatchObject({ ok: true, email_sent: false });
      await submit(true, true, id);
      expect(mocks.deliver).not.toHaveBeenCalled();
      expect(db.writes.mock.calls.flat()).toEqual(["subscriber_list_memberships", "widget_submissions", "widget_events"]);
    });
  it.each(["subscriber_list_memberships", "widget_submissions"])(
    "recovers a failed %s write with two retries", async table => {
      const db = mockData(true, true, false, table);
      expect((await submit(true, true, id)).status).toBe(503);
      expect((await submit(true, true, id)).status).toBe(200);
      expect(await (await submit(true, true, id)).json()).toMatchObject({ replayed: true });
      const successes = db.writes.mock.calls.flat();
      successes.splice(successes.indexOf(table), 1);
      expect(successes).toEqual(["subscriber_list_memberships", "widget_submissions", "widget_events"]);
      expect(mocks.deliver).toHaveBeenCalledTimes(1);
    });
  it("counts the saved response before an uncertain provider result and never resends it", async () => {
    const db = mockData(true, true);
    mocks.deliver.mockRejectedValueOnce(new Error("timeout"));
    expect(await (await submit(true, true, id)).json()).toMatchObject({ ok: true, email_sent: false });
    expect(await (await submit(true, true, id)).json()).toMatchObject({ replayed: true });
    expect(db.writes.mock.calls.flat()).toEqual(["subscriber_list_memberships", "widget_submissions", "widget_events"]);
    expect(db.writes.mock.invocationCallOrder[2]).toBeLessThan(mocks.deliver.mock.invocationCallOrder[0]);
    expect(mocks.deliver).toHaveBeenCalledTimes(1);
  });
  it("acknowledges retries without repeating membership, conversion or delivery", async () => {
    const db = mockData(true, true);
    expect((await submit(true, true, id)).status).toBe(200);
    const retry = await submit(true, true, id);
    expect(await retry.json()).toEqual({ ok: true, replayed: true, download_url: null });
    expect(db.writes.mock.calls.flat()).toEqual(["subscriber_list_memberships", "widget_submissions", "widget_events"]);
    expect(mocks.deliver).toHaveBeenCalledTimes(1);
  });
  it("only delivers once for overlapping identical requests", async () => {
    const db = mockData(true, true);
    const replies = await Promise.all([submit(true, true, id), submit(true, true, id)]);
    expect(replies.map(r => r.status)).toEqual([200, 200]);
    expect(db.writes.mock.calls.flat().filter(t => t === "widget_events")).toHaveLength(1);
    expect(mocks.deliver).toHaveBeenCalledTimes(1);
  });
  it("rejects malformed attempt IDs before database access", async () => {
    expect((await submit(true, true, "bad")).status).toBe(400);
    expect(mocks.from).not.toHaveBeenCalled();
  });
  it.each(["sandbox", "workspace-missing", "workspace-error", "workspace-unknown"])(
    "keeps the file fallback without sending for %s", async state => {
      mockData(false, false, false, state);
      const response = await submit(true);
      expect(await response.json()).toMatchObject({ ok: true, email_sent: false, download_url: expect.any(String) });
      expect(mocks.deliver).not.toHaveBeenCalled();
    });
  it("records a new grant and uses the persisted choice for requested delivery", async () => {
    const db = mockData(false, true);
    expect((await submit(true)).status).toBe(200);
    expect(db.insert).toHaveBeenCalledWith(expect.objectContaining({
      consent_analytics_tracking: true, consent_email_marketing: true, consent_version: version,
    }));
    expect(mocks.deliver).toHaveBeenCalledWith(expect.objectContaining({ trackingAllowed: true }));
  });
  it.each([[true, false, true], [true, true, false], [false, false, true]] as const)(
    "preserves existing or concurrent permissions (existing %s, saved %s, checked %s)",
    async (existing, permission, checked) => {
      const db = mockData(existing, permission, !existing);
      expect((await submit(checked)).status).toBe(200);
      expect(db.update).not.toHaveBeenCalled();
      expect(mocks.deliver).toHaveBeenCalledWith(expect.objectContaining({ trackingAllowed: false }));
    });
  it("rejects stale subscription notices and invalid choices before creating a contact", async () => {
    const db = mockData(false, false);
    expect((await submit(true, false)).status).toBe(409);
    expect((await submit("true")).status).toBe(409);
    expect(db.insert).not.toHaveBeenCalled();
    expect(mocks.deliver).not.toHaveBeenCalled();
  });
});
