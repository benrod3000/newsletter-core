import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const state = vi.hoisted(() => ({ enabled: false, active: true, matched: true, valid: true, writes: 0, filters: {} as Record<string, unknown>, rateAllowed: true }));
vi.mock("@/lib/client-context", () => ({ getClientContextFromJWT: () => ({ userId: "user", workspaceId: "workspace", email: "test@example.invalid" }) }));
vi.mock("@/lib/totp", () => ({ generateTOTPSecret: () => "ABCDEFGHIJKLMNOP", getTOTPUri: () => "otpauth://fixture", verifyTOTP: () => state.valid, generateRecoveryCodes: () => ["AABBCCDDEE"] }));
vi.mock("@/lib/rate-limit", () => ({ rateLimit: async () => ({ allowed: state.rateAllowed }) }));
vi.mock("@/lib/audit-log", () => ({ logAudit: vi.fn(), AUDIT_ACTIONS: {}, extractRequestMeta: () => ({}) }));
vi.mock("@/lib/supabase", () => ({ getSupabaseClient: () => ({ from: () => {
  let writing = false;
  const filters: Record<string, unknown> = {};
  const q = {
    eq: (k: string,v: unknown) => { filters[k] = v; return q; },
    filter: (k: string,op: string,v: unknown) => { filters[k] = { op, value: v }; return q; },
    is: (k: string,v: unknown) => { filters[k] = v; return q; },
    select: () => q,
    update: () => { writing = true; return q; },
    single: async () => ({ data: state.active ? { totp_enabled: state.enabled, totp_secret: "ORIGINALSECRET", recovery_codes: ["AABBCCDDEE"] } : null, error: null }),
    maybeSingle: async () => {
      state.filters = filters;
      if (!state.active || !state.matched || (writing && filters.totp_enabled !== state.enabled)) return { data: null, error: null };
      if (writing) { state.writes++; return { data: { id: "user" }, error: null }; }
      return { data: { totp_enabled: state.enabled }, error: null };
    }
  }; return q;
} }) }));
const setup = await import("../../../app/api/auth/totp/setup/route");
const enable = await import("../../../app/api/auth/totp/enable/route");
const disable = await import("../../../app/api/auth/totp/disable/route");
function req(body: unknown = {}) { return new NextRequest("https://example.invalid/api/auth/totp", { method: "POST", body: JSON.stringify(body) }); }
beforeEach(() => { Object.assign(state, { enabled: false, active: true, matched: true, valid: true, writes: 0, filters: {}, rateAllowed: true }); });
describe("TOTP enrollment management", () => {
  it("returns status only, and never generates a replacement for an enrolled user", async () => {
    state.enabled = true;
    const res = await setup.GET(req());
    expect(await res.json()).toEqual({ enabled: true });
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect((await setup.POST(req())).status).toBe(409);
  });
  it("rejects replacement even with a correct code for the proposed new secret", async () => {
    state.enabled = true;
    expect((await enable.POST(req({ secret: "ABCDEFGHIJKLMNOP", code: "123456" }))).status).toBe(409);
    expect(state.writes).toBe(0);
    expect(state.filters).toMatchObject({ workspace_id: "workspace", is_active: true, totp_enabled: false });
  });
  it("permits first enrollment", async () => {
    expect((await enable.POST(req({ secret: "ABCDEFGHIJKLMNOP", code: "123456" }))).status).toBe(200);
    expect(state.writes).toBe(1);
  });
  it("requires a current code to disable", async () => {
    state.enabled = true;
    expect((await disable.POST(req())).status).toBe(400);
    state.valid = false;
    expect((await disable.POST(req({ code: "123456" }))).status).toBe(401);
    expect(state.writes).toBe(0);
  });
  it("requires unchanged enrollment and accepts a valid recovery code", async () => {
    state.enabled = true; state.valid = false;
    expect((await disable.POST(req({ code: "AABBCCDDEE" }))).status).toBe(200);
    expect(state.filters).toMatchObject({ totp_enabled: true, totp_secret: "ORIGINALSECRET", workspace_id: "workspace", recovery_codes: { op: "eq", value: "{AABBCCDDEE}" } });
    state.matched = false;
    expect((await disable.POST(req({ code: "AABBCCDDEE" }))).status).toBe(409);
  });
  it("blocks rate-limited disable attempts", async () => {
    state.enabled = true; state.rateAllowed = false;
    expect((await disable.POST(req({ code: "123456" }))).status).toBe(429);
    expect(state.writes).toBe(0);
  });
});
