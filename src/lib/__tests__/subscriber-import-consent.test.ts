import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NextRequest } from "next/server";

/**
 * Route-level regression: importing an address already present must not
 * overwrite its suppression, unsubscribe, or consent state.
 * Supabase's ignoreDuplicates option produces ON CONFLICT DO NOTHING.
 */
const lookup = vi.fn();
vi.mock("@/lib/import-existing-emails", () => ({ legacyImportMatches: lookup }));
const upsert = vi.fn();
const select = vi.fn();
const logAudit = vi.fn();

vi.mock("@/lib/supabase", () => ({
  getSupabaseClient: () => ({
    from: (table: string) => {
      if (table !== "subscribers") throw new Error(`unexpected table: ${table}`);
      return { upsert };
    },
  }),
}));

vi.mock("@/lib/with-workspace", () => ({
  withWorkspace: (handler: (args: unknown) => Promise<Response>) =>
    (req: NextRequest) => handler({
      req,
      ctx: { workspaceId: "11111111-1111-4111-8111-111111111111", userId: "editor-1", email: "editor@example.com" },
      params: { workspaceId: "11111111-1111-4111-8111-111111111111" },
    }),
}));

vi.mock("@/lib/audit-log", () => ({
  logAudit: (...args: unknown[]) => logAudit(...args),
  extractRequestMeta: () => ({ ip: null, ua: null }),
  AUDIT_ACTIONS: { SUBSCRIBER_IMPORTED: "subscriber_imported" },
}));

const { POST } = await import("../../../app/api/clients/[workspaceId]/subscribers/import/route");
const invoke = (req: NextRequest) => POST(req, {
  params: Promise.resolve({ workspaceId: "11111111-1111-4111-8111-111111111111" }),
});

function request(csv: string, extra: Record<string, unknown> = {}) {
  return { json: async () => ({ csv, ...extra }) } as unknown as NextRequest;
}

beforeEach(() => {
  vi.clearAllMocks();
  lookup.mockResolvedValue(new Set());
  upsert.mockReturnValue({ select });
  select.mockResolvedValue({ data: [{ id: "new-1" }], error: null });
});

describe("workspace subscriber CSV import", () => {
  it("does not change a matching contact, even when consent and confirmed are requested", async () => {
    // In a real database this email already exists and is suppressed. The
    // database returns no inserted rows for ON CONFLICT DO NOTHING.
    select.mockResolvedValue({ data: [], error: null });
    const res = await invoke(request("email,first_name\noptedout@example.com,Changed", {
      confirmed: true,
      consent_confirmed: true,
    }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ processed: 0, existing: 1 });
    expect(upsert).toHaveBeenCalledWith(
      [expect.objectContaining({
        email: "optedout@example.com",
        workspace_id: "11111111-1111-4111-8111-111111111111",
      })],
      { onConflict: "workspace_id,email", ignoreDuplicates: true }
    );
    // An existing row is never updated; its opt-out and consent history survive.
  });

  it("creates new imports without marketing consent unless separately attested", async () => {
    const res = await invoke(request("email\nnew@example.com", { confirmed: true }));
    expect(res.status).toBe(200);
    const [rows] = upsert.mock.calls[0];
    expect(rows[0].confirmed).toBe(true);
    expect(rows[0].consent_email_marketing).toBe(false);
    expect(rows[0].consented_at).toBeUndefined();
  });

  it("deduplicates case-insensitive source emails within a chunk", async () => {
    const res = await invoke(request("email,first_name\nA@Example.com,First\na@example.com,Second"));
    expect(await res.json()).toMatchObject({ processed: 1, duplicates: 1, existing: 0 });
    const [rows] = upsert.mock.calls[0];
    expect(rows).toHaveLength(1);
    expect(rows[0].email).toBe("a@example.com");
  });

  it("rejects a missing or ambiguous email header before writing", async () => {
    expect((await invoke(request("first_name\nJane"))).status).toBe(422);
    expect((await invoke(request("email,email\na@example.com,b@example.com"))).status).toBe(422);
    expect(upsert).not.toHaveBeenCalled();
  });

  it.each(["status", "consent_email_marketing", "Email Marketing Status", "Suppressed", "custom_flag"])(
    "blocks blanket permission before the first write for %s across chunks",
    async (header) => {
      const options = { confirmed: true, consent_confirmed: true };
      for (const row of ["A@example.com,subscribed", "a@example.com,unsubscribed"]) {
        const res = await invoke(request(`email,"${header}"\n${row}`, options));
        expect(res.status).toBe(422);
        expect((await res.json()).error).toContain("Uncheck email permission");
      }
      expect(upsert).not.toHaveBeenCalled();
    }
  );

  it("imports mixed statuses without granting permission when unchecked", async () => {
    const res = await invoke(request("email,status\na@example.com,subscribed\nb@example.com,unsubscribed", { confirmed: true }));
    expect(res.status).toBe(200);
    const [rows, options] = upsert.mock.calls[0];
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.consent_email_marketing).toBe(false);
      expect(row.consented_at).toBeUndefined();
    }
    expect(options.ignoreDuplicates).toBe(true);
  });

  it("accepts attested contacts in the supported format", async () => {
    const res = await invoke(request("email,first_name,city\nfan@example.com,Joe,Los Angeles", { consent_confirmed: true }));
    expect(res.status).toBe(200);
    expect(upsert.mock.calls[0][0][0].consent_email_marketing).toBe(true);
  });

  it("reports committed rows when a later batch fails", async () => {
    const lines = Array.from({ length: 501 }, (_, i) => `person${i}@example.com`);
    select
      .mockResolvedValueOnce({ data: Array.from({ length: 500 }, (_, i) => ({ id: String(i) })), error: null })
      .mockResolvedValueOnce({ data: null, error: { message: "database detail person500@example.com" } });
    const res = await invoke(request(["email", ...lines].join("\n")));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      error: "Import stopped. Check your list before retrying.", processed: 500, existing: 0,
    });
    expect(upsert).toHaveBeenCalledTimes(2);
  });
});

it("skips a legacy match and reports it without writing", async () => {
  lookup.mockResolvedValueOnce(new Set(["fan@example.com"]));
  const res = await invoke(request("email\nFan@example.com"));
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ processed: 0, existing: 1 });
  expect(upsert).not.toHaveBeenCalled();
});

it("stops before writing when existing contacts cannot be checked", async () => {
  lookup.mockResolvedValueOnce(null);
  const res = await invoke(request("email\nfan@example.com"));
  expect(res.status).toBe(503);
  expect(upsert).not.toHaveBeenCalled();
});

it("identifies the row and field without copying rejected values", async () => {
  const res = await invoke(request("email,date_of_birth,latitude,longitude\nfan@example.com,private-date,private-lat,private-lon"));
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.skippedDetails).toEqual(expect.arrayContaining([
    "Row 2: ignored date_of_birth (expected YYYY-MM-DD)",
    "Row 2: ignored latitude (expected a number)",
    "Row 2: ignored longitude (expected a number)",
  ]));
  expect(JSON.stringify(body)).not.toContain("private-");
});
