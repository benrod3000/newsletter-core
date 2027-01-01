import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { signAdminHeaders } from "../admin-context";
import { DELETE } from "../../../app/api/admin/subscribers/[id]/route";

const WS = "11111111-1111-4111-8111-111111111111";
const CONTACT = "22222222-2222-4222-8222-222222222222";
const OTHER = "33333333-3333-4333-8333-333333333333";

function request(role: string, scope: string, id: string, tamper = false) {
  const headers = new Headers({
    "x-admin-username": "synthetic-operator",
    "x-admin-role": role,
    "x-admin-client-id": scope,
    "x-admin-signature": signAdminHeaders(`synthetic-operator:${tamper ? "viewer" : role}:${scope}`),
  });
  return DELETE(new NextRequest("https://example.invalid/api/admin/subscribers/" + id, {
    method: "DELETE", headers,
  }), { params: Promise.resolve({ id }) });
}

beforeEach(() => {
  vi.stubEnv("ADMIN_HMAC_SECRET", "synthetic-test-only-hmac");
  // Do not mock the route or its authorization. No storage can be initialized.
  vi.stubEnv("SUPABASE_URL", undefined);
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", undefined);
});
afterEach(() => vi.unstubAllEnvs());

describe("legacy erasure hold using signed admin context", () => {
  it("rejects an injected owner role", async () => {
    expect((await request("owner", WS, CONTACT, true)).status).toBe(401);
  });
  it.each(["editor", "viewer"])("rejects signed %s", async role => {
    expect((await request(role, WS, CONTACT)).status).toBe(403);
  });
  it("rejects invalid target IDs", async () => {
    expect((await request("owner", WS, "bad")).status).toBe(422);
  });
  it("holds repeated signed requests without checking record existence or initializing storage", async () => {
    const outcomes = await Promise.all([
      request("owner", WS, CONTACT),
      request("owner", WS, CONTACT),
      request("owner", WS, OTHER),
      request("owner", "", CONTACT),
    ]);
    for (const response of outcomes) {
      expect(response.status).toBe(409);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(await response.json()).toEqual({
        error: "Permanent erasure requires a verified privacy request and operator review. No records were changed.",
        code: "ERASURE_REVIEW_REQUIRED",
      });
    }
  });
});
