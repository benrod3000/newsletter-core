import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NextRequest } from "next/server";
import crypto from "node:crypto";

const state = vi.hoisted(() => ({ consumed: false, writes: 0, filters: [] as Array<[string, string, string]> }));
vi.mock("@/lib/jwt", () => ({ hashPassword: async () => "new-hash" }));
vi.mock("@/lib/rate-limit", () => ({ rateLimit: async () => ({ allowed: true }) }));
vi.mock("@/lib/client-ip", () => ({ getClientIp: () => "127.0.0.1" }));
vi.mock("@/lib/turnstile", () => ({ verifyTurnstileToken: async () => true }));
vi.mock("@/lib/password-policy", () => ({ passwordProblem: () => null }));
vi.mock("@/lib/logger", () => ({ logError: vi.fn() }));
vi.mock("@/lib/audit-log", () => ({ logAudit: vi.fn(), AUDIT_ACTIONS: { PASSWORD_CHANGED: "password_changed" } }));
vi.mock("@/lib/supabase", () => ({
  getSupabaseClient: () => ({
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({ data: { id: "user-1", workspace_id: "workspace-1", reset_token_expires_at: "2099-01-01T00:00:00Z" }, error: null }),
        }),
      }),
      update: () => {
        const filters: Array<[string, string, string]> = [];
        const query = {
          eq: (key: string, value: string) => { filters.push(["eq", key, value]); return query; },
          gt: (key: string, value: string) => { filters.push(["gt", key, value]); return query; },
          select: () => query,
          maybeSingle: async () => {
            state.filters = filters;
            if (state.consumed && filters.some(([op, key]) => op === "eq" && key === "reset_token_hash")) {
              return { data: null, error: null };
            }
            state.consumed = true;
            state.writes++;
            return { data: { id: "user-1" }, error: null };
          },
        };
        return query;
      },
    }),
  }),
}));

const { POST } = await import("../../../app/api/auth/reset-password/route");
function request() {
  return { json: async () => ({ token: "test-token", password: "Test-password-123!", turnstile_token: "mock" }), headers: new Headers() } as unknown as NextRequest;
}

beforeEach(() => { state.consumed = false; state.writes = 0; state.filters = []; });

describe("atomic reset token consumption", () => {
  it("allows only one of two requests that both read the same valid token", async () => {
    const responses = await Promise.all([POST(request()), POST(request())]);
    expect(responses.map(r => r.status).sort()).toEqual([200, 400]);
    expect(state.writes).toBe(1);
    expect(state.filters).toContainEqual(["eq", "id", "user-1"]);
    expect(state.filters).toContainEqual(["eq", "reset_token_hash", crypto.createHash("sha256").update("test-token").digest("hex")]);
    expect(state.filters).toContainEqual(["gt", "reset_token_expires_at", expect.any(String)]);
  });
});
