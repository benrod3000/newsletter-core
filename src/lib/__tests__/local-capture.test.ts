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
}, 30000);
