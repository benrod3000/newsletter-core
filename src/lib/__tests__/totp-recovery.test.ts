import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
const s = vi.hoisted(() => ({ active: true, role: "viewer", codes: ["AABBCCDDEE"], writeError: false, token: vi.fn(() => "session"), filters: {} as Record<string, unknown> }));
vi.mock("@/lib/jwt", () => ({ verifyPendingTOTPJWT: () => ({ workspaceId: "w", userId: "u", email: "old@example.invalid", role: "owner" }), createClientJWT: s.token }));
vi.mock("@/lib/totp", () => ({ verifyTOTP: () => false }));
vi.mock("@/lib/rate-limit", () => ({ rateLimit: async () => ({ allowed: true }) }));
vi.mock("@/lib/audit-log", () => ({ logAudit: vi.fn(), AUDIT_ACTIONS: {}, extractRequestMeta: () => ({ ip: "", ua: "" }) }));
vi.mock("@/lib/record-login", () => ({ recordLogin: vi.fn() }));
vi.mock("@/lib/supabase", () => ({ getSupabaseClient: () => ({ from: () => {
  const filters: Record<string, unknown> = {};
  let replacement: string[] = [];
  const q = {
    select: () => q,
    eq: (k: string, v: unknown) => { filters[k] = v; return q; },
    filter: (k: string, _op: string, v: unknown) => { filters[k] = v; return q; },
    update: (v: { recovery_codes: string[] }) => { replacement = v.recovery_codes; return q; },
    single: async () => ({ data: s.active ? { totp_enabled: true, totp_secret: "fixture", recovery_codes: [...s.codes], role: s.role, email: "current@example.invalid" } : null, error: null }),
    maybeSingle: async () => {
      s.filters = filters;
      if (s.writeError) return { data: null, error: { message: "write failed" } };
      if (!s.active || filters.recovery_codes !== `{${s.codes.join(",")}}`) return { data: null, error: null };
      s.codes = replacement;
      return { data: { id: "u" }, error: null };
    },
  }; return q;
} }) }));
const { POST } = await import("../../../app/api/auth/totp/verify/route");
function request(code: unknown = "AABBCCDDEE") {
  return new NextRequest("https://example.invalid/api/auth/totp/verify", { method: "POST", body: JSON.stringify({ partial_token: "fixture", code }) });
}
beforeEach(() => { s.active = true; s.role = "viewer"; s.codes = ["AABBCCDDEE"]; s.writeError = false; s.token.mockClear(); s.filters = {}; });
describe("recovery code redemption", () => {
  it("allows only one concurrent redemption", async () => {
    const results = await Promise.all([POST(request()), POST(request())]);
    expect(results.map(r => r.status).sort()).toEqual([200, 401]);
    expect(s.token).toHaveBeenCalledTimes(1);
    expect(s.codes).toEqual([]);
    expect(s.filters).toMatchObject({ workspace_id: "w", is_active: true, totp_enabled: true, totp_secret: "fixture" });
    expect(s.token).toHaveBeenCalledWith("w", "u", "current@example.invalid", "viewer", expect.any(Number));
  });
  it("fails closed if consumption cannot be persisted", async () => {
    s.writeError = true;
    expect((await POST(request())).status).toBe(503);
    expect(s.token).not.toHaveBeenCalled();
  });
  it("rejects unknown roles before consuming a code", async () => {
    s.role = "unknown";
    expect((await POST(request())).status).toBe(403);
    expect(s.codes).toEqual(["AABBCCDDEE"]);
    expect(s.token).not.toHaveBeenCalled();
  });
  it("rejects inactive accounts and malformed codes", async () => {
    s.active = false;
    expect((await POST(request())).status).toBe(404);
    expect((await POST(request(123456))).status).toBe(400);
    expect(s.token).not.toHaveBeenCalled();
  });
});
