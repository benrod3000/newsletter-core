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

test.runIf(process.env.RC_LOCAL_CAPTURE === "1").each([
  "pickup 1", "pickup 2", "pickup 3", "pickup 4", "click list",
  "timeout then rejection", "withdrawal during timeout",
])("%s: concurrent scheduled pickup and stale recovery do not duplicate delivery", async scenario => {
  const revoke = scenario === "withdrawal during timeout";
  const resend = revoke || scenario === "timeout then rejection";
  const provider = resend ? "resend" : "sendgrid";
  expect(process.env.GITHUB_ACTIONS).toBe("true");
  expect(process.env.SUPABASE_URL).toMatch(/^http:\/\/(127\.0\.0\.1|localhost):\d+$/);
  const db = getSupabaseClient();
  const org = randomUUID(), ws = randomUUID(), user = randomUUID(), id = randomUUID();
  const owner = "owner@example.invalid";
  const accepted = randomUUID(), declined = randomUUID(), uncertain = randomUUID(), withdrawn = randomUUID();
  const old = new Date(Date.now() - 3600000).toISOString();
  await db.from("organizations").insert({ id: org, name: "Scheduled CI" }).throwOnError();
  await db.from("clients").insert({ id: ws, org_id: org, name: "Local", slug: ws,
    email_provider: provider, sandbox_mode: true }).throwOnError();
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

  const clickList = randomUUID();
  if (scenario === "click list") {
    const source = randomUUID();
    await db.from("campaigns").insert({id:source,workspace_id:ws,subject:"Source",editor_html:"<p>Source</p>",channel:"email",status:"sent",last_sent_at:old}).throwOnError();
    const ids = [accepted,declined,uncertain];
    await db.from("subscribers").update({consent_analytics_tracking:true}).eq("workspace_id",ws).throwOnError();
    await db.from("campaign_events").insert(ids.map(key => ({subscriber_id:key,workspace_id:ws,campaign_id:source,
      email:key+"@example.invalid",event_type:"click",url:"https://example.invalid/tour"}))).throwOnError();
    const {data:added} = await db.rpc("save_click_list",{p_workspace:ws,p_actor:user,p_campaign:source,p_list:clickList,
      p_name:"Scheduled click fixture",p_members:Object.fromEntries(ids.map(key=>[key,key+"@example.invalid"]))}).throwOnError();
    expect(added).toBe(3);
    await db.from("campaigns").update({audience:"list:"+clickList}).eq("id",id).throwOnError();
  }
  const send = vi.mocked(dispatchEmail);
  send.mockClear();
  const attempts = new Set<string>();
  send.mockImplementation(async ({ subscriberId }, config) => {
    expect(config).toMatchObject({ provider, sandbox: true });
    if (!subscriberId) throw new Error("Missing scheduled recipient");
    const first = !attempts.has(subscriberId);
    attempts.add(subscriberId);
    // Simulate a lost acknowledgement. The provider may have accepted the message.
    // One retry succeeds. The other is refused or loses permission before retry.
    const timeout = first && (subscriberId === uncertain || (resend && subscriberId === accepted));
    if (revoke && subscriberId === uncertain && first) {
      await db.from("subscribers").update({ suppressed: true, consent_email_marketing: false })
        .eq("workspace_id", ws).eq("id", uncertain).throwOnError();
    }
    const success = subscriberId === accepted && !timeout;
    return { provider, fallbackUsed: false, success,
      error: success ? undefined : { code: timeout ? "TIMEOUT" : "REJECTED", message: "Simulated result", retryable: timeout },
    };
  });
  const expectedCalls = [accepted, declined, uncertain, ...(resend ? [accepted] : []),
    ...(resend && !revoke ? [uncertain] : [])].sort();
  const { POST: testEmail } = await import("../../../app/api/clients/[workspaceId]/campaigns/[id]/test/route");
  const { GET: estimate } = await import("../../../app/api/clients/[workspaceId]/campaigns/[id]/audience-estimate/route");
  const params = {params:Promise.resolve({workspaceId:ws,id})};
  const headers = {Authorization:"Bearer " + createClientJWT(ws,user,owner,"owner"),"Content-Type":"application/json"};
  const preview = await estimate(new NextRequest("http://localhost/audience-estimate",{headers}),params);
  expect(preview.status).toBe(200);
  expect(await preview.json()).toMatchObject({count:3,audience:scenario === "click list" ? "list:"+clickList : "confirmed"});
  const blocked = await testEmail(new NextRequest("http://localhost/test",{
    method:"POST",headers,body:JSON.stringify({email:owner})
  }),params);
  expect(blocked.status).toBe(409);
  expect(await blocked.json()).toEqual({error:expect.stringContaining("Sandbox is on")});
  expect(send).not.toHaveBeenCalled();
  const secret = randomUUID();
  vi.stubEnv("CRON_SECRET", secret);
  const cron = () => new NextRequest("http://localhost/api/admin/campaigns/process",
    { headers: { Authorization: "Bearer " + secret, host: "newsletter.example.invalid", "x-forwarded-proto": "https" } });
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

    const { data: campaign } = await db.from("campaigns").select("status,sent_count,delivery_attempt_id")
      .eq("id", id).single().throwOnError();

    expect(campaign.delivery_attempt_id).toBeTruthy();
    const { data: job } = await db.from("campaign_jobs").select("id,delivery_attempt_id,delivery_snapshot,total")
      .eq("campaign_id", id).single().throwOnError();
    const { data: pickupRows } = await db.from("campaign_job_recipients")
      .select("subscriber_id,status,claimed_at,dispatch_started_at").eq("job_id",job.id).throwOnError();
    // Report stages without logging addresses, delivery snapshots or tokens.
    const stages = JSON.stringify({ reports, status: campaign.status, queued: job.total,
      recipients: pickupRows.map(row => ({ status: row.status, claimed: !!row.claimed_at,
        reserved: !!row.dispatch_started_at })) });
    const expected = [accepted, declined, uncertain].sort();
    expect(job.total, stages).toBe(3);
    expect(pickupRows.map(row => row.subscriber_id).sort(), stages).toEqual(expected);
    expect(send.mock.calls.map(([p]) => p.subscriberId).sort(), stages).toEqual(expectedCalls);
    for (const [message] of send.mock.calls) {
      expect(message.idempotencyKey).toBe(`campaign/${job.id}/${message.subscriberId}`);
    }
    if (resend) {
      const retries = send.mock.calls.filter(([p]) => p.subscriberId === accepted);
      expect(retries[1][0]).toEqual(retries[0][0]);
    }
    expect(campaign, stages).toMatchObject({ status: "sending", sent_count: 1 });
    expect(job.delivery_attempt_id).toBe(campaign.delivery_attempt_id);
    expect(job.delivery_snapshot).toMatchObject({ sandbox: true, subject: "Local scheduled fixture" });
    expect(await reviewRequest()).toMatchObject({ total: 0, candidates: [] });
    await db.from("campaign_jobs").update({ started_at: old }).eq("id", job.id).throwOnError();
    await db.from("campaign_job_recipients").update({ dispatch_started_at: old, claimed_at: old })
      .eq("job_id", job.id).eq("subscriber_id", uncertain).throwOnError();
    const recovery = await recover(cron());
    expect(recovery.status).toBe(200);
    const snapshot = await recovery.json();
    expect(snapshot.data.pendingReview).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(snapshot)).toContain(job.id);
    expect(send).toHaveBeenCalledTimes(expectedCalls.length);
    const { data: rows } = await db.from("campaign_job_recipients").select("subscriber_id,status")
      .eq("job_id", job.id).throwOnError();
    expect(Object.fromEntries(rows.map(row => [row.subscriber_id, row.status]))).toEqual({
      [accepted]: "sent", [declined]: "failed", [uncertain]: "pending",
    });
    expect(await reviewRequest()).toMatchObject({ total: 1, jobId: job.id, readOnly: true,
      candidates: [{ subscriber_id: uncertain }] });
    // Follow the actual recipient-specific one-click URL without making an HTTP request.
    const message = send.mock.calls.find(([p]) => p.subscriberId === accepted)?.[0];
    const link = new URL(message?.listUnsubscribe ?? "");
    expect(link.origin).toBe("https://newsletter.example.invalid");
    expect(link.pathname).toBe("/api/unsubscribe");
    expect(link.searchParams.has("token")).toBe(true);
    const { POST: unsubscribe } = await import("../../../app/api/unsubscribe/route");
    const optOut = () => unsubscribe(new NextRequest(link, {
      method:"POST", headers:{"Content-Type":"application/x-www-form-urlencoded"},
      body:"List-Unsubscribe=One-Click",
    }));
    expect((await optOut()).status).toBe(200);
    const readContact = async () => (await db.from("subscribers")
      .select("suppressed,suppressed_at,suppressed_reason,consent_email_marketing,consent_analytics_tracking")
      .eq("id",accepted).eq("workspace_id",ws).single().throwOnError()).data;
    const removed = await readContact();
    expect(removed).toMatchObject({suppressed:true,suppressed_reason:"unsubscribe",
      suppressed_at:expect.any(String),consent_email_marketing:false,consent_analytics_tracking:false});
    expect((await optOut()).status).toBe(200);
    expect(await readContact()).toEqual(removed);
    const after = await estimate(new NextRequest("http://localhost/audience-estimate",{headers}),params);
    const remaining = revoke ? [declined] : [declined, uncertain].sort();
    expect(await after.json()).toMatchObject({count:remaining.length,audience:scenario === "click list" ? "list:"+clickList : "confirmed"});
    const nextJob = randomUUID();
    await db.from("campaign_jobs").insert({id:nextJob,workspace_id:ws,total:0}).throwOnError();
    const {data:queued} = await db.rpc("enqueue_campaign_recipients",
      {p_job_id:nextJob,p_workspace:ws,p_audience:"confirmed",
        ...(scenario === "click list" ? { p_list_id: clickList } : {})}).throwOnError();
    expect(queued).toBe(remaining.length);
    const {data:next} = await db.from("campaign_job_recipients").select("subscriber_id")
      .eq("job_id",nextJob).throwOnError();
    expect(next.map(r=>r.subscriber_id).sort()).toEqual(remaining);
    expect(send).toHaveBeenCalledTimes(expectedCalls.length);
    await db.from("campaign_jobs").delete().eq("id",nextJob).throwOnError();
    // Keep this round's simulated interruption out of the next global recovery scan.
    await db.from("campaign_jobs").update({ started_at: new Date().toISOString() })
      .eq("id", job.id).throwOnError();
  } finally {
    vi.unstubAllEnvs();
  }
}, 30000);

test.runIf(process.env.RC_LOCAL_CAPTURE === "1")("a manual broadcast stays on its one-member list before and after one-click unsubscribe", async () => {
  expect(process.env.GITHUB_ACTIONS).toBe("true");
  expect(process.env.SUPABASE_URL).toMatch(/^http:\/\/(127\.0\.0\.1|localhost):\d+$/);
  const db = getSupabaseClient();
  const org = randomUUID(), ws = randomUUID(), user = randomUUID(), list = randomUUID();
  const member = randomUUID(), outside = randomUUID(), owner = "owner@example.invalid";
  const audience = "list:" + list;
  await db.from("organizations").insert({ id: org, name: "List isolation" }).throwOnError();
  await db.from("clients").insert({ id: ws, org_id: org, name: "Local", slug: ws,
    email_provider: "resend", sandbox_mode: true }).throwOnError();
  await db.from("workspace_users").insert({ id: user, workspace_id: ws, email: owner,
    password_hash: "disabled", role: "owner", is_active: true }).throwOnError();
  await db.from("subscribers").insert([member, outside].map(id => ({
    id, email: id + "@example.invalid", workspace_id: ws, confirmed: true,
    consent_email_marketing: true, suppressed: false, consented_at: new Date().toISOString(),
  }))).throwOnError();
  await db.from("subscriber_lists").insert({id:list, workspace_id:ws, name:"One member"}).throwOnError();
  await db.from("subscriber_list_memberships").insert({
    workspace_id:ws, list_id:list, subscriber_id:member,
  }).throwOnError();

  const send = vi.mocked(dispatchEmail);
  send.mockReset();
  send.mockResolvedValue({provider:"resend", fallbackUsed:false, success:true});
  const { issueReviewReceipt } = await import("../broadcast-review");
  const { POST: deliver } = await import("../../../app/api/clients/[workspaceId]/campaigns/[id]/send/route");
  const { GET: estimate } = await import("../../../app/api/clients/[workspaceId]/campaigns/[id]/audience-estimate/route");
  const headers = { Authorization:"Bearer " + createClientJWT(ws,user,owner,"owner"),
    "Content-Type":"application/json", host:"newsletter.example.invalid" };
  async function broadcast(expected: number) {
    const id = randomUUID();
    const {data: draft} = await db.from("campaigns").insert({id, workspace_id:ws, subject:"List check",
      editor_html:"<p>List check</p>", channel:"email", status:"draft", audience})
      .select("updated_at").single().throwOnError();
    const params = {params:Promise.resolve({workspaceId:ws,id})};
    const preview = await estimate(new NextRequest("http://localhost/audience-estimate",{headers}),params);
    expect(await preview.json()).toMatchObject({count:expected, audience});
    // Sandbox prevents a real preview. Issue a receipt only for this local draft revision.
    const receipt = issueReviewReceipt({workspaceId:ws,campaignId:id,userId:user,revision:draft.updated_at});
    const submit = () => deliver(new NextRequest("http://localhost/send", {
      method:"POST", headers, body:JSON.stringify({review_receipt:receipt}),
    }),params);
    const result = await submit();
    expect(result.status).toBe(200);
    const report = await result.json();
    expect(report).toMatchObject({queued:expected,sentCount:expected,failedCount:0,remaining:0});
    const {data: rows} = await db.from("campaign_job_recipients").select("subscriber_id")
      .eq("job_id",report.jobId).throwOnError();
    expect(rows.map(row => row.subscriber_id)).toEqual(expected ? [member] : []);
    if (expected) expect((await submit()).status).toBe(409);
  }

  await broadcast(1);
  expect(send).toHaveBeenCalledTimes(1);
  const [message, config] = send.mock.calls[0];
  expect(config).toMatchObject({provider:"resend", sandbox:true});
  expect(message.subscriberId).toBe(member);
  const link = new URL(message.listUnsubscribe ?? "");
  expect(link.pathname).toBe("/api/unsubscribe");
  const { POST: unsubscribe } = await import("../../../app/api/unsubscribe/route");
  const response = await unsubscribe(new NextRequest(link, {
    method:"POST", headers:{"Content-Type":"application/x-www-form-urlencoded"},
    body:"List-Unsubscribe=One-Click",
  }));
  expect(response.status).toBe(200);
  await broadcast(0);
  expect(send).toHaveBeenCalledTimes(1);
  const {data: eligible} = await db.from("subscribers").select("id").eq("workspace_id",ws)
    .eq("confirmed",true).eq("consent_email_marketing",true).eq("suppressed",false).throwOnError();
  expect(eligible).toEqual([{id:outside}]);
}, 30000);
