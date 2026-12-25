import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { expect, test, vi } from "vitest";
import { getSupabaseClient } from "../supabase";
import { createClientJWT } from "../jwt";
import { dispatchEmail } from "../email/dispatcher";
import { GET as pickup } from "../../../app/api/admin/campaigns/process/route";
import { GET as recover } from "../../../app/api/admin/campaigns/recover/route";
import { GET as review } from "../../../app/api/clients/[workspaceId]/campaigns/[id]/reconciliation/route";

vi.mock("../email/dispatcher", async (original) => ({
  ...await original<typeof import("../email/dispatcher")>(), dispatchEmail: vi.fn(),
}));
vi.mock("../sms/dispatcher", () => ({ dispatchSms: vi.fn() }));

test.runIf(process.env.RC_LOCAL_CAPTURE === "1")("scheduled email survives concurrent pickup and stale recovery without redispatch", async () => {
  expect(process.env.GITHUB_ACTIONS).toBe("true");
  expect(process.env.SUPABASE_URL).toMatch(/^http:\/\/(127\.0\.0\.1|localhost):\d+$/);
  const db = getSupabaseClient();
  const org = randomUUID(), ws = randomUUID(), user = randomUUID(), id = randomUUID();
  const owner = "owner@example.invalid";
  const accepted = randomUUID(), declined = randomUUID(), uncertain = randomUUID(), withdrawn = randomUUID();
  const old = new Date(Date.now() - 3600000).toISOString();
  await db.from("organizations").insert({ id: org, name: "Scheduled CI" }).throwOnError();
  await db.from("clients").insert({ id: ws, org_id: org, name: "Local", slug: ws,
    email_provider: "sendgrid", sandbox_mode: true }).throwOnError();
  await db.from("workspace_users").insert({ id: user, workspace_id: ws, email: owner,
    password_hash: "disabled", role: "owner", is_active: true }).throwOnError();
  await db.from("subscribers").insert([accepted, declined, uncertain, withdrawn].map(key => ({
    id: key, email: key + "@example.invalid", workspace_id: ws, confirmed: true,
    consent_email_marketing: true, suppressed: false, consented_at: old,
  }))).throwOnError();
  await db.from("campaigns").insert({ id, workspace_id: ws, subject: "Local scheduled fixture",
    editor_html: "<p>Local fixture</p>", channel: "email", status: "scheduled",
    audience: "confirmed", scheduled_for: old }).throwOnError();
  await db.from("subscribers").update({ suppressed: true, consent_email_marketing: false })
    .eq("id", withdrawn).throwOnError();

  const send = vi.mocked(dispatchEmail);
  send.mockImplementation(async ({ subscriberId }) => ({
    provider: "sendgrid", fallbackUsed: false, success: subscriberId === accepted,
    error: subscriberId === accepted ? undefined : { code: "FIXTURE", message: "Simulated result", retryable: subscriberId === uncertain },
  }));
  const secret = randomUUID();
  vi.stubEnv("CRON_SECRET", secret);
  const cron = () => new NextRequest("http://localhost/api/admin/campaigns/process",
    { headers: { Authorization: "Bearer " + secret } });
  const reviewRequest = async () => {
    const req = new NextRequest("http://localhost/api/clients/" + ws + "/campaigns/" + id + "/reconciliation",
      { headers: { Authorization: "Bearer " + createClientJWT(ws, user, owner, "owner") } });
    const response = await review(req, { params: Promise.resolve({ workspaceId: ws, id }) });
    expect(response.status).toBe(200);
    return response.json();
  };
  try {
    const responses = await Promise.all([pickup(cron()), pickup(cron())]);
    const reports = await Promise.all(responses.map(r => r.json()));
    expect(reports.map(r => r.processed).sort()).toEqual([0, 1]);
    expect(reports.every(r => r.ok)).toBe(true);
    expect(send.mock.calls.map(([p]) => p.subscriberId).sort()).toEqual([accepted, declined, uncertain].sort());
    const { data: campaign } = await db.from("campaigns").select("status,sent_count,delivery_attempt_id")
      .eq("id", id).single().throwOnError();
    expect(campaign).toMatchObject({ status: "sending", sent_count: 1 });
    expect(campaign.delivery_attempt_id).toBeTruthy();
    const { data: job } = await db.from("campaign_jobs").select("id,delivery_attempt_id,delivery_snapshot")
      .eq("campaign_id", id).single().throwOnError();
    expect(job.delivery_attempt_id).toBe(campaign.delivery_attempt_id);
    expect(job.delivery_snapshot).toMatchObject({ sandbox: true, subject: "Local scheduled fixture" });
    expect(await reviewRequest()).toMatchObject({ total: 0, candidates: [] });
    await db.from("campaign_jobs").update({ started_at: old }).eq("id", job.id).throwOnError();
    await db.from("campaign_job_recipients").update({ dispatch_started_at: old, claimed_at: old })
      .eq("job_id", job.id).eq("subscriber_id", uncertain).throwOnError();
    const recovery = await recover(cron());
    expect(recovery.status).toBe(200);
    expect(JSON.stringify(await recovery.json())).toContain(job.id);
    expect(send).toHaveBeenCalledTimes(3);
    const { data: rows } = await db.from("campaign_job_recipients").select("subscriber_id,status")
      .eq("job_id", job.id).throwOnError();
    expect(Object.fromEntries(rows.map(row => [row.subscriber_id, row.status]))).toEqual({
      [accepted]: "sent", [declined]: "failed", [uncertain]: "pending",
    });
    expect(await reviewRequest()).toMatchObject({ total: 1, jobId: job.id, readOnly: true,
      candidates: [{ subscriber_id: uncertain }] });
  } finally {
    vi.unstubAllEnvs();
  }
}, 30000);
