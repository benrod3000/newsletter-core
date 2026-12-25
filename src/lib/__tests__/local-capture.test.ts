import { test, expect, vi } from "vitest";
import { NextRequest } from "next/server";
import { randomUUID } from "node:crypto";
import { getSupabaseClient } from "../supabase";
import { createClientJWT } from "../jwt";
import { POST } from "../../../app/api/public/forms/[id]/submit/route";
import { GET } from "../../../app/api/clients/[workspaceId]/widgets/analytics/route";
import { sendLeadMagnetEmail } from "../email/lead-magnet";

vi.mock("../email/lead-magnet", () => ({ sendLeadMagnetEmail: vi.fn() }));

test.runIf(process.env.RC_LOCAL_CAPTURE === "1")("saved submissions reach only their workspace's report, once per attempt", async () => {
  expect(process.env.GITHUB_ACTIONS).toBe("true");
  expect(process.env.SUPABASE_URL).toMatch(/^http:\/\/(127\.0\.0\.1|localhost):\d+$/);
  const db = getSupabaseClient();
  const org = randomUUID(), ws = randomUUID(), user = randomUUID(), id = randomUUID();
  const owner = "owner@example.invalid";
  const file = "https://example.invalid/tour.pdf";
  await db.from("organizations").insert({ id: org, name: "Local capture" }).throwOnError();
  await db.from("clients").insert({ id: ws, org_id: org, name: "Tour", slug: ws, sandbox_mode: true }).throwOnError();
  await db.from("workspace_users").insert({ id: user, workspace_id: ws, email: owner,
    password_hash: "disabled", role: "owner", is_active: true }).throwOnError();
  await db.from("widgets").insert({ id, workspace_id: ws, name: "Tour", slug: id, type: "lead_magnet",
    is_active: true, download_url: file, subscribe_to_list: false, collect_location: false }).throwOnError();

  async function submit(attempt_id: string) {
    const req = new NextRequest("http://localhost/api/public/forms/" + id + "/submit", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ attempt_id, email: "fan@example.invalid", link_source: "instagram-story",
        permission_version: "capture-analytics-v1", displayed_subscription: false, analytics_consent: false }),
    });
    const response = await POST(req, { params: Promise.resolve({ id }) });
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(200);
    return body;
  }
  const attempt = randomUUID();
  expect(await submit(attempt)).toMatchObject({ ok: true, email_sent: false, download_url: file });
  expect(await submit(attempt)).toMatchObject({ ok: true, replayed: true });
  expect(await submit(randomUUID())).toMatchObject({ ok: true, email_sent: false });
  expect(sendLeadMagnetEmail).not.toHaveBeenCalled();
  const { data } = await db.from("subscribers").select("consent_email_marketing").eq("workspace_id",ws).throwOnError();
  expect(data).toEqual([{ consent_email_marketing: false }]);

  const token = createClientJWT(ws,user,owner,"owner");
  const report = (workspaceId: string) => GET(new NextRequest("http://localhost/api/clients/" + workspaceId + "/widgets/analytics?days=7",
    { headers: { Authorization: "Bearer " + token } }), { params: Promise.resolve({ workspaceId }) });
  expect([401,403]).toContain((await report(randomUUID())).status);
  const result = await report(ws);
  expect(result.status).toBe(200);
  expect((await result.json()).widgets).toMatchObject([{ id, submissions: 2,
    contactBreakdown: { "instagram-story": { total: 2, new: 1, existing: 1, unknown: 0 } } }]);

  // Keep this after the acquisition totals above. Exercise the actual handlers
  // against the same contact, including a fresh form attempt after withdrawal.
  const { data: contact } = await db.from("subscribers").select("id")
    .eq("workspace_id", ws).eq("email", "fan@example.invalid").single().throwOnError();
  await db.from("subscribers").update({ suppressed: true, suppressed_reason: "unsubscribe",
    suppressed_at: new Date().toISOString(), consent_email_marketing: false })
    .eq("workspace_id", ws).eq("id", contact.id).throwOnError();
  const { POST: add, DELETE: bulk } = await import("../../../app/api/clients/[workspaceId]/subscribers/route");
  const { DELETE: remove } = await import("../../../app/api/clients/[workspaceId]/subscribers/[id]/route");
  const request = (method: string, payload?: object) => new NextRequest("http://localhost/api/clients/" + ws + "/subscribers", {
    method, headers: { Authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const params = { params: Promise.resolve({ workspaceId: ws }) };
  expect((await remove(request("DELETE"), { params: Promise.resolve({ workspaceId: ws, id: contact.id }) })).status).toBe(409);
  const removed = await bulk(request("DELETE", { ids: [contact.id] }), params);
  expect(removed.status).toBe(200);
  expect(await removed.json()).toMatchObject({ deleted: 0, deletedIds: [] });
  expect((await add(request("POST", { email: "FAN@example.invalid" }), params)).status).toBe(409);

  await db.from("widgets").update({ subscribe_to_list: true }).eq("id", id).throwOnError();
  const retry = await POST(new NextRequest("http://localhost/api/public/forms/" + id + "/submit", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ attempt_id: randomUUID(), email: "Fan@Example.invalid",
      permission_version: "capture-analytics-v1", displayed_subscription: true, analytics_consent: true }),
  }), { params: Promise.resolve({ id }) });
  expect(retry.status).toBe(200);
  expect(sendLeadMagnetEmail).not.toHaveBeenCalled();
  const { data: finalRows } = await db.from("subscribers")
    .select("id,email,suppressed,suppressed_reason,consent_email_marketing,consent_analytics_tracking")
    .eq("workspace_id", ws).throwOnError();
  expect(finalRows).toEqual([{ id: contact.id, email: "fan@example.invalid", suppressed: true,
    suppressed_reason: "unsubscribe", consent_email_marketing: false, consent_analytics_tracking: false }]);
}, 30000);

test.runIf(process.env.RC_LOCAL_CAPTURE === "1")("CSV routes respect legacy suppression and concurrent imports", async () => {
  expect(process.env.GITHUB_ACTIONS).toBe("true");
  expect(process.env.SUPABASE_URL).toMatch(/^http:\/\/(127\.0\.0\.1|localhost):\d+$/);
  const db = getSupabaseClient();
  const org = randomUUID(), ws = randomUUID(), other = randomUUID(), user = randomUUID();
  const owner = "owner@example.invalid";
  await db.from("organizations").insert({ id: org, name: "Local import" }).throwOnError();
  for (const id of [ws, other]) {
    await db.from("clients").insert({ id, org_id: org, name: "CSV", slug: id, sandbox_mode: true }).throwOnError();
  }
  await db.from("workspace_users").insert({ id: user, workspace_id: ws, email: owner,
    password_hash: "disabled", role: "owner", is_active: true }).throwOnError();
  await db.from("subscribers").insert([
    { workspace_id: ws, email: "Fan@Example.invalid", suppressed: true, consent_email_marketing: false },
    { workspace_id: other, email: "Tour@Example.invalid", suppressed: true, consent_email_marketing: false },
  ]).throwOnError();
  const { POST: client } = await import("../../../app/api/clients/[workspaceId]/subscribers/import/route");
  const { POST: admin } = await import("../../../app/api/admin/subscribers/import/route");
  const { signAdminHeaders } = await import("../admin-context");
  const token = createClientJWT(ws,user,owner,"owner");
  const run = async (legacy: boolean, email: string) => {
    const headers = new Headers({ "content-type": "application/json", Authorization: "Bearer " + token });
    if (legacy) {
      headers.set("x-admin-username", "fixture");
      headers.set("x-admin-role", "owner");
      headers.set("x-admin-client-id", ws);
      headers.set("x-admin-signature", signAdminHeaders("fixture:owner:" + ws));
    }
    const req = new NextRequest("http://localhost/import", { method: "POST", headers,
      body: JSON.stringify({ csv: "email\n" + email, confirmed: true, consent_confirmed: true }) });
    const result = legacy ? await admin(req) : await client(req, { params: Promise.resolve({ workspaceId: ws }) });
    expect(result.status).toBe(200);
    return (await result.json()).processed;
  };
  vi.stubEnv("ADMIN_HMAC_SECRET", randomUUID());
  try {
    expect(await run(true, "fan@example.invalid")).toBe(0);
    expect(await run(false, "FAN@example.invalid")).toBe(0);
    expect(await run(false, "fan+show@example.invalid")).toBe(1);
    const counts = await Promise.all([run(true, "Tour@example.invalid"), run(false, "TOUR@example.invalid")]);
    expect(counts.sort()).toEqual([0,1]);
    const { data } = await db.from("subscribers").select("email,suppressed,consent_email_marketing")
      .eq("workspace_id", ws).throwOnError();
    expect(data).toHaveLength(3);
    const { GET: download } = await import("../../../app/api/clients/[workspaceId]/subscribers/export/route");
    const { parseCsv } = await import("../parse-csv");
    const exportCsv = (workspaceId: string, jwt: string) => download(
      new NextRequest("http://localhost/export?search=Tour", {headers:{Authorization:"Bearer "+jwt}}),
      {params:Promise.resolve({workspaceId})});
    const response = await exportCsv(ws,token);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    const [header,...exported] = parseCsv(await response.text());
    expect(exported).toHaveLength(1);
    expect(exported[0][header.indexOf("email")]).toBe("tour@example.invalid");
    expect(header).not.toContain("unsubscribe_token");
    expect([401,403]).toContain((await exportCsv(other,token)).status);
    const viewer = randomUUID();
    const viewerEmail = "viewer@example.invalid";
    await db.from("workspace_users").insert({id:viewer,workspace_id:ws,email:viewerEmail,
      password_hash:"disabled",role:"viewer",is_active:true}).throwOnError();
    expect((await exportCsv(ws,createClientJWT(ws,viewer,viewerEmail,"viewer"))).status).toBe(403);
    expect(data).toContainEqual({ email: "Fan@Example.invalid", suppressed: true, consent_email_marketing: false });
  } finally {
    vi.unstubAllEnvs();
  }
}, 30000);
