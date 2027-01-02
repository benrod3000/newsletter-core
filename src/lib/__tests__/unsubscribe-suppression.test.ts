import { describe, it, expect, vi, beforeEach } from "vitest";
import type { NextRequest } from "next/server";

type Subscriber = {
  id: string;
  unsubscribe_token: string;
  suppressed: boolean;
  suppressed_reason: string | null;
  suppressed_at: string | null;
  consent_email_marketing: boolean;
  consent_analytics_tracking?: boolean;
};
const TOKEN = "22222222-2222-4222-8222-222222222222";
const UNKNOWN = "33333333-3333-4333-8333-333333333333";
const ORIGINAL = "2026-12-01T15:00:00.000Z";
let rows: Subscriber[];
let failOn: number | null;
let missingOn: number | null;
let calls: number;
const writes: Array<{ payload: Partial<Subscriber>; token: string; nullTimestamp: boolean | undefined }> = [];
const remove = vi.fn();
const from = vi.fn((table: string) => {
  expect(table).toBe("subscribers");
  let payload: Partial<Subscriber>;
  let token: string;
  let nullTimestamp: boolean | undefined;
  const q = {
    delete: remove,
    update: (value: Partial<Subscriber>) => { payload = value; return q; },
    eq: (column: string, value: string) => {
      expect(column).toBe("unsubscribe_token");
      token = value;
      return q;
    },
    is: (column: string, value: null) => {
      expect([column, value]).toEqual(["suppressed_at", null]);
      nullTimestamp = true;
      return q;
    },
    not: (column: string, operator: string, value: null) => {
      expect([column, operator, value]).toEqual(["suppressed_at", "is", null]);
      nullTimestamp = false;
      return q;
    },
    select: async (column: string) => {
      expect(column).toBe("id");
      calls++;
      writes.push({ payload, token, nullTimestamp });
      if (calls === failOn) return { data: null, error: { message: "unavailable" } };
      if (calls === missingOn) return { data: null, error: null };
      const matches = rows.filter(row => row.unsubscribe_token.toLowerCase() === token.toLowerCase()
        && (nullTimestamp === undefined || (row.suppressed_at === null) === nullTimestamp));
      for (const row of matches) Object.assign(row, payload);
      return { data: matches.map(row => ({ id: row.id })), error: null };
    },
  };
  return q;
});
vi.mock("@/lib/supabase", () => ({ getSupabaseClient: () => ({ from,
  rpc: async (name: string, { p_token }: { p_token: string }) => {
    expect(name).toBe("withdraw_email_tracking");
    const { data, error } = await from("subscribers").update({ consent_analytics_tracking: false })
      .eq("unsubscribe_token", p_token).select("id");
    return { data: data?.length === 1, error };
  },
}) }));
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));
const { POST } = await import("../../../app/api/unsubscribe/route");

function body(token: unknown) {
  return { url: "https://example.invalid/api/unsubscribe", json: async () => ({ token }) } as unknown as NextRequest;
}
function oneClick(token: string) {
  return { url: "https://example.invalid/api/unsubscribe?token=" + encodeURIComponent(token) } as unknown as NextRequest;
}
beforeEach(() => {
  rows = [
    { id: "one", unsubscribe_token: TOKEN, suppressed: false, suppressed_reason: null, suppressed_at: null, consent_email_marketing: true },
    { id: "other", unsubscribe_token: UNKNOWN, suppressed: false, suppressed_reason: null, suppressed_at: null, consent_email_marketing: true },
  ];
  failOn = null; missingOn = null; calls = 0; writes.length = 0;
  vi.clearAllMocks();
});

describe("token unsubscribe", () => {
  it("suppresses and withdraws marketing consent without deleting or modifying another contact", async () => {
    const untouched = { ...rows[1] };
    const res = await POST(body(TOKEN));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, removed: true });
    expect(rows[0]).toMatchObject({ suppressed: true, suppressed_reason: "unsubscribe", consent_email_marketing: false });
    expect(rows[0].consent_analytics_tracking).toBe(false);
    expect(Date.parse(rows[0].suppressed_at!)).not.toBeNaN();
    expect(rows[1]).toEqual(untouched);
    expect(writes).toHaveLength(1);
    expect(remove).not.toHaveBeenCalled();
  });
  it("records a prior bounce recipient's explicit opt-out without resetting suppression time", async () => {
    Object.assign(rows[0], { suppressed: true, suppressed_reason: "bounce", suppressed_at: ORIGINAL });
    const res = await POST(oneClick(TOKEN));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("");
    expect(rows[0]).toMatchObject({ suppressed: true, suppressed_reason: "unsubscribe", suppressed_at: ORIGINAL, consent_email_marketing: false });
    expect(writes).toHaveLength(2);
    expect(writes[1].payload).not.toHaveProperty("suppressed_at");
    expect(remove).not.toHaveBeenCalled();
  });
  it("repairs suppression on an eligible row with a stale timestamp", async () => {
    rows[0].suppressed_at = ORIGINAL;
    const res = await POST(body(TOKEN));
    expect(await res.json()).toEqual({ ok: true, removed: true });
    expect(rows[0]).toMatchObject({ suppressed: true, suppressed_reason: "unsubscribe", suppressed_at: ORIGINAL, consent_email_marketing: false });
  });
  it("is idempotent, preserving the timestamp through a repeated click", async () => {
    await POST(body(TOKEN));
    const timestamp = rows[0].suppressed_at;
    const res = await POST(oneClick(TOKEN));
    expect(res.status).toBe(200);
    expect(rows[0].suppressed_at).toBe(timestamp);
    expect(rows[0].consent_email_marketing).toBe(false);
  });
  it("does not treat an unknown token as success on either path", async () => {
    rows = [];
    expect((await POST(oneClick(TOKEN))).status).toBe(404);
    expect(await (await POST(body(TOKEN))).json()).toEqual({ ok: true, removed: false });
  });
  it("rejects malformed tokens without touching the database", async () => {
    expect((await POST(oneClick("x"))).status).toBe(404);
    expect(await (await POST(body("22222222-2222-2222-2222-22222222222-"))).json()).toEqual({ ok: true, removed: false });
    expect(from).not.toHaveBeenCalled();
  });
  it("rejects missing body token", async () => {
    expect((await POST(body(undefined))).status).toBe(400);
    expect(from).not.toHaveBeenCalled();
  });
  it.each([1, 2])("fails closed on a database error in update %s", async (attempt) => {
    Object.assign(rows[0], { suppressed: true, suppressed_reason: "bounce", suppressed_at: ORIGINAL });
    failOn = attempt;
    expect((await POST(oneClick(TOKEN))).status).toBe(500);
    expect(rows[0].consent_email_marketing).toBe(true);
  });
  it("returns a JSON error on a failed fallback write instead of token-existence success", async () => {
    rows[0].suppressed_at = ORIGINAL;
    failOn = 2;
    expect((await POST(body(TOKEN))).status).toBe(500);
    expect(rows[0].suppressed).toBe(false);
  });
  it.each([1, 2])("treats missing result from update %s as a failure", async (attempt) => {
    rows[0].suppressed_at = ORIGINAL;
    missingOn = attempt;
    expect((await POST(oneClick(TOKEN))).status).toBe(500);
  });
});

function trackingRequest(token: string, action = "disable_tracking") {
  return { url: "https://example.invalid/api/unsubscribe", json: async () => ({ action, tracking_token: token }) } as unknown as NextRequest;
}

describe("independent analytics withdrawal", () => {
  it("changes only tracking for the matching contact and supports repeats", async () => {
    rows[0].consent_analytics_tracking = true;
    const before = { ...rows[0] };
    const other = { ...rows[1] };
    for (let i = 0; i < 2; i++) {
      const response = await POST(trackingRequest(TOKEN));
      expect(await response.json()).toEqual({ tracking_disabled: true });
      expect(rows[0]).toEqual({ ...before, consent_analytics_tracking: false });
      expect(rows[1]).toEqual(other);
    }
  });
  it("rejects unknown actions without unsubscribing", async () => {
    expect((await POST(trackingRequest(TOKEN, "unknown"))).status).toBe(400);
    expect(writes).toHaveLength(0);
  });
  it("rejects an invalid or unknown token without reporting success", async () => {
    expect((await POST(trackingRequest("oops"))).status).toBe(400);
    expect((await POST(trackingRequest("44444444-4444-4444-8444-444444444444"))).status).toBe(404);
  });
  it("fails closed on database errors", async () => {
    failOn = 1;
    expect((await POST(trackingRequest(TOKEN))).status).toBe(500);
    expect(rows[0].suppressed).toBe(false);
  });
});
