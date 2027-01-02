import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const state = vi.hoisted(() => ({
  suppressed: false, consent: true, scope: "", role: "owner", calls: [] as { table: string; fields: string; filters: Record<string, unknown>; service: boolean }[],
  fail: "", found: true, writes: 0, eventCount: 1, failLater: false,
}));
const WS = "11111111-1111-4111-8111-111111111111";
const SUB = "22222222-2222-4222-8222-222222222222";
const OTHER = "33333333-3333-4333-8333-333333333333";
const stamp = "2026-12-18T12:00:00Z";
vi.mock("@/lib/logger", () => ({ logError: vi.fn() }));
vi.mock("@/lib/with-workspace", () => ({
  withWorkspace: (handler: (args: unknown) => unknown, options: { minRole: string }) =>
    async (_req: NextRequest, route: { params: Promise<unknown> }) => {
      if (options.minRole === "owner" && state.role !== "owner") return new Response(null, { status: 403 });
      return handler({ params: await route.params, ctx: { workspaceId: WS }, db: { from: query(false) } });
    },
}));
vi.mock("@/lib/admin-context", () => ({
  getAdminContextFromHeaders: () => ({ username: "fixture", role: state.role, clientId: state.scope }),
}));
vi.mock("@/lib/supabase", () => ({ getSupabaseClient: () => ({ from: query(true) }) }));

function query(service: boolean) {
  return (table: string) => {
    const call = { table, fields: "", filters: {} as Record<string, unknown>, service };
    state.calls.push(call);
    const linked = { workspace_id: WS, subscriber_id: SUB };
    const rows: Record<string, Record<string, unknown>[]> = {
      subscribers: [{ id: SUB, workspace_id: WS, email: "fan@example.invalid", confirmed: true,
        phone_number: "+12025550123", phone: "secret-legacy-phone",
        confirmation_token: "secret-confirm", unsubscribe_token: "secret-unsubscribe",
        future_token: "secret-future", referrer: "secret-referrer", ip: "192.0.2.1", consent_email_marketing: state.consent, suppressed: state.suppressed }],
      campaign_events: [{ id: "a", ...linked, occurred_at: stamp, event_type: "click", url: "secret-url", metadata: { key: "secret-event" } }],
      subscriber_tags: [{ id: 1, ...linked, tag: "merch", created_at: stamp }],
      subscriber_notes: [{ id: "a", ...linked, note: "prefers vinyl", created_at: stamp, created_by: "secret-author" }],
      subscriber_list_memberships: [{ id: 1, ...linked, list_id: "list-a" }],
      widget_submissions: [
        { id: "a", ...linked, email: "fan@example.invalid", ip_address: "192.0.2.1",
          referrer: "secret-referrer", ip_context: { city: "Los Angeles", latitude: 34, future_token: "secret-nested", region: { token: "secret-object" } } },
        { id: "b", ...linked, workspace_id: OTHER, email: "other@example.invalid" },
        { id: "c", ...linked, subscriber_id: null, email: "detached@example.invalid" },
      ],
    };
    let after: string | null = null;
    let limit = Infinity;
    function result() {
      if (table === state.fail) return { data: null, error: { message: "synthetic failure" } };
      if (table === "campaign_events" && state.failLater && after !== null) return { data: null, error: { message: "later page failed" } };
      if (table === "campaign_events" && state.eventCount !== 1) rows[table] = Array.from({ length: state.eventCount }, (_, i) => ({ ...linked, id: String(i).padStart(6, "0"), occurred_at: stamp, event_type: "click" }));
      const matched = (rows[table] ?? []).filter(row =>
        Object.entries(call.filters).every(([key, value]) => row[key] === value) && (after === null || String(row.id) > after)).slice(0, limit);
      const fields = call.fields.split(",").map(field => field.trim());
      return { data: matched.map(row => fields.includes("*") ? row :
        Object.fromEntries(Object.entries(row).filter(([key]) => fields.includes(key)))), error: null };
    }
    const q = {
      select: (fields: string) => { call.fields = fields; return q; },
      eq: (key: string, value: unknown) => { call.filters[key] = value; return q; },
      order: () => q, limit: (size: number) => { limit = size; return q; }, gt: (_key: string, value: string) => { after = value; return q; },
      maybeSingle: () => { const r = result(); return { data: state.found ? r.data?.[0] ?? null : null, error: r.error }; },
      single: () => { const r = result(); return { data: r.data?.[0] ?? null, error: r.error }; },
      then: (resolve: (value: ReturnType<typeof result>) => unknown) => Promise.resolve(result()).then(resolve),
      insert: () => {
        state.writes++;
        if (state.fail === "audit_disconnect") throw new Error("synthetic disconnect");
        return { error: table === state.fail ? { message: "synthetic failure" } : null };
      },
    };
    return q;
  };
}
import { GET as workspaceGET } from "../../../app/api/clients/[workspaceId]/gdpr/export/[subscriberId]/route";
import { GET as adminGET, DELETE as adminDELETE } from "../../../app/api/admin/subscribers/[id]/route";
import { exportedNetworkGeography } from "../privacy-export";
const req = new NextRequest("https://example.invalid/");
const workspaceExport = (subscriberId = SUB) => workspaceGET(req, { params: Promise.resolve({ workspaceId: WS, subscriberId }) });
const adminExport = () => adminGET(req, { params: Promise.resolve({ id: SUB }) });

beforeEach(() => {
  state.suppressed = false;
  state.consent = true;
  state.scope = WS;
  state.role = "owner"; state.calls = []; state.fail = ""; state.found = true; state.writes = 0; state.eventCount = 1; state.failLater = false;
});
describe("legacy contact permissions", () => {
  const remove = () => adminDELETE(req, { params: Promise.resolve({ id: SUB }) });
  it.each(["editor", "viewer"])("denies %s deletion before lookup", async role => {
    state.role = role;
    expect((await remove()).status).toBe(403);
    expect(state.calls).toHaveLength(0);
  });
  it.each([[true, true], [false, false], [true, false], [false, true]])(
    "blocks permanent erasure without lookup, suppression %s and consent %s",
    async (suppressed, consent) => {
      state.suppressed = suppressed;
      state.consent = consent;
      const response = await remove();
      expect(response.status).toBe(409);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(await response.json()).toMatchObject({ code: "ERASURE_REVIEW_REQUIRED" });
      expect(state.calls).toHaveLength(0);
      expect(state.writes).toBe(0);
    }
  );
  it("limits scoped exports and does not look up foreign targets on erasure", async () => {
    state.scope = OTHER;
    expect((await adminExport()).status).toBe(404);
    expect((await remove()).status).toBe(409);
    expect(state.calls.map(c => [c.table, c.filters])).toEqual(
      [["subscribers", { id: SUB, workspace_id: OTHER }]]
    );
    expect(state.writes).toBe(0);
  });
});
describe("contact privacy downloads", () => {
  it("uses explicit projections and only exports linked subject records", async () => {
    const res = await workspaceExport();
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const json = await res.text();
    expect(json).not.toContain("secret-");
    expect(json).not.toContain("other@example.invalid");
    expect(json).not.toContain("detached@example.invalid");
    const report = JSON.parse(json);
    expect(report.subscriber).toMatchObject({ email: "fan@example.invalid", phone_number: "+12025550123", consent_email_marketing: true, ip: "192.0.2.1" });
    expect(report.campaigns).toEqual([{ id: "a", occurred_at: stamp, event_type: "click" }]);
    expect(report.tags).toEqual([{ tag: "merch", created_at: stamp }]);
    expect(report.notes[0]).toMatchObject({ note: "prefers vinyl" });
    expect(report.list_memberships).toEqual([{ list_id: "list-a" }]);
    expect(report.capture_form_submissions).toHaveLength(1);
    expect(report.capture_form_submissions[0].ip_context).toMatchObject({ city: "Los Angeles", latitude: 34, region: null });
    expect(report.export_scope).toMatchObject({ complete_subject_access_response: false, linked_records_only: true });
    expect(state.calls).toHaveLength(6);
    for (const call of state.calls) {
      expect(call.fields).not.toContain("*");
      expect(call.filters).toEqual(call.table === "subscribers" ? { id: SUB, workspace_id: WS } : { workspace_id: WS, subscriber_id: SUB });
      expect(call.service).toBe(call.table === "widget_submissions");
    }
    expect(state.writes).toBe(0);
  });
  it.each(["viewer", "editor"])("blocks %s before any subject reads", async role => {
    state.role = role;
    expect((await workspaceExport()).status).toBe(403);
    expect(state.calls).toEqual([]);
  });
  it("rejects malformed IDs before accessing records", async () => {
    expect((await workspaceExport("bad")).status).toBe(422);
    expect(state.calls).toEqual([]);
  });
  it("does not read child records if the subject was not found in this workspace", async () => {
    state.found = false;
    expect((await workspaceExport()).status).toBe(404);
    expect(state.calls.map(call => call.table)).toEqual(["subscribers"]);
  });
  it("returns no partial export for a failed related-record read", async () => {
    state.fail = "widget_submissions";
    const res = await workspaceExport();
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Export failed; no partial export returned" });
  });
  it.each(["viewer", "editor"])("blocks legacy %s before any subject reads", async role => {
    state.role = role;
    expect((await adminExport()).status).toBe(403);
    expect(state.calls).toEqual([]);
    expect(state.writes).toBe(0);
  });
  it("does not disclose database errors or return partial legacy exports", async () => {
    state.fail = "campaign_events";
    const res = await adminExport();
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Export failed; no partial export returned" });
    expect(state.writes).toBe(0);
  });
  it.each(["gdpr_audit_events", "audit_disconnect"])("withholds the file on %s", async failure => {
    state.fail = failure;
    const res = await adminExport();
    expect(state.writes).toBe(1);
    expect(res.status).toBe(503);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(await res.json()).toEqual({
      error: "Could not confirm the export audit record. No file was returned.",
    });
  });
  it("walks beyond the database row ceiling", async () => {
    state.eventCount = 1001;
    const res = await adminExport();
    expect(res.status).toBe(200);
    expect((await res.json()).events).toHaveLength(1001);
    expect(state.calls.filter(call => call.table === "campaign_events")).toHaveLength(2);
  });
  it("fails closed when a later page fails or the cap is exceeded", async () => {
    state.eventCount = 1001;
    state.failLater = true;
    expect((await adminExport()).status).toBe(500);
    state.failLater = false;
    state.eventCount = 10001;
    expect((await adminExport()).status).toBe(500);
    expect(state.writes).toBe(0);
  });
  it("also excludes unsafe fields from the legacy admin download", async () => {
    const res = await adminExport();
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const json = await res.text();
    expect(json).not.toContain("secret-");
    expect(JSON.parse(json)).toMatchObject({ subscriber: { email: "fan@example.invalid", phone_number: "+12025550123" },
      export_scope: { complete_subject_access_response: false, legacy_subscriber_and_events_only: true } });
    expect(state.calls.find(call => call.table === "campaign_events")?.filters).toEqual({ subscriber_id: SUB, workspace_id: WS });
    expect(state.writes).toBe(1); // existing legacy admin audit, not a contact mutation
  });
  it("rejects invalid, nested or out-of-range network geography", () => {
    expect(exportedNetworkGeography(["unknown"])).toBeNull();
    expect(exportedNetworkGeography({ latitude: 100, longitude: -181, city: { nested: "secret" }, arbitrary: "secret" })).toBeNull();
  });
});
