import { describe, it, expect, vi, beforeEach } from "vitest";
import { newCapturePermission, MARKETING_NOTICE, ANALYTICS_NOTICE } from "../capture-permission";
import { NextRequest } from "next/server";
import { POST } from "../../../app/api/public/forms/[id]/submit/route";

const mocks = vi.hoisted(() => ({ from: vi.fn(), deliver: vi.fn() }));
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
function mockData(existing: boolean, permission: boolean, race = false) {
  const insert = vi.fn();
  const update = vi.fn();
  let first = true;
  mocks.from.mockImplementation((table: string) => {
    let columns = "";
    const query = {
      select: (select: string) => { columns = select; return query; },
      eq: () => query,
      insert: (payload: object) => {
        if (table !== "subscribers") return { error: null };
        insert(payload);
        return query;
      },
      update,
      single: async () => race ? { error: { code: "23505" } } : { data: saved },
      maybeSingle: async () => {
        if (table === "widgets") return { data: widget };
        if (table === "clients") return { data: null };
        if (columns === "consent_analytics_tracking") return { data: { consent_analytics_tracking: permission } };
        const found = existing || !first;
        first = false;
        return { data: found ? saved : null };
      },
    };
    return query;
  });
  return { insert, update };
}
function submit(analytics: unknown, displayed = true) {
  return POST(new NextRequest("https://test.invalid/api/public/forms/" + id + "/submit", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "sample@example.test", permission_version: version,
      displayed_subscription: displayed, analytics_consent: analytics }),
  }), { params: Promise.resolve({ id }) });
}
describe("Capture Form submission permissions", () => {
  beforeEach(() => {
    mocks.from.mockReset();
    mocks.deliver.mockReset().mockResolvedValue({ sent: true });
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
