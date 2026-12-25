import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NextRequest } from "next/server";

const lookup = vi.fn();
vi.mock("@/lib/import-existing-emails", () => ({ legacyImportMatches: lookup }));
const upsert = vi.fn();
const select = vi.fn();
const adminContext = vi.fn();

vi.mock("@/lib/admin-context", () => ({
  getAdminContextFromHeaders: (...args: unknown[]) => adminContext(...args),
}));
vi.mock("@/lib/supabase", () => ({
  getSupabaseClient: () => ({
    from: (table: string) => {
      if (table !== "subscribers") throw new Error(`unexpected table: ${table}`);
      return { upsert };
    },
  }),
}));

const { POST } = await import("../../../app/api/admin/subscribers/import/route");

function request(csv: string) {
  return {
    headers: new Headers({ "content-type": "application/json" }),
    json: async () => ({ csv, confirmed: true }),
  } as unknown as NextRequest;
}

beforeEach(() => {
  vi.clearAllMocks();
  lookup.mockResolvedValue(new Set());
  adminContext.mockReturnValue({ role: "owner", clientId: "11111111-1111-4111-8111-111111111111" });
  upsert.mockReturnValue({ select });
  select.mockResolvedValue({ data: [], error: null });
});

describe("legacy admin CSV import", () => {
  it("never updates an existing unsubscribed or suppressed email", async () => {
    const res = await POST(request("email,first_name\noptedout@example.com,Changed"));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ processed: 0, notAdded: 1 });
    expect(upsert).toHaveBeenCalledWith(
      [expect.objectContaining({ email: "optedout@example.com" })],
      { onConflict: "workspace_id,email", ignoreDuplicates: true }
    );
  });

  it("blocks viewers from importing", async () => {
    adminContext.mockReturnValue({ role: "viewer", clientId: "11111111-1111-4111-8111-111111111111" });
    const res = await POST(request("email\na@example.com"));
    expect(res.status).toBe(403);
    expect(upsert).not.toHaveBeenCalled();
  });
});

it("skips a legacy match and reports it without writing", async () => {
  lookup.mockResolvedValueOnce(new Set(["fan@example.com"]));
  const res = await POST(request("email\nFan@example.com"));
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ processed: 0, notAdded: 1 });
  expect(upsert).not.toHaveBeenCalled();
});

it("stops before writing when existing contacts cannot be checked", async () => {
  lookup.mockResolvedValueOnce(null);
  const res = await POST(request("email\nfan@example.com"));
  expect(res.status).toBe(503);
  expect(upsert).not.toHaveBeenCalled();
});
