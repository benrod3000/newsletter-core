import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { expect, test, vi } from "vitest";
import { POST as confirm } from "../../../app/api/confirm/route";
import { GET as click } from "../../../app/api/track/click/route";
import { GET as openPixel } from "../../../app/api/track/open/route";
import { POST as unsubscribe } from "../../../app/api/unsubscribe/route";
import { buildHtmlFromEditor, type MergeRecipient } from "../campaign-personalization";
import { buildTrackedLeadMagnetUrl } from "../email/lead-magnet";
import { buildRecipientEmail } from "../email/recipient-email";
import { getSupabaseClient } from "../supabase";

const baseUrl = "https://example.invalid";
const product = baseUrl + "/tour-tee";
const download = baseUrl + "/tour.pdf";
const editor = `<a href="${product}">Tour tee</a>`;
const formHeaders = { "content-type": "application/x-www-form-urlencoded" };

function render(subscriber: MergeRecipient, campaignId: string) {
  const mail = buildRecipientEmail({
    baseHtml: buildHtmlFromEditor(editor), subject: "Tour", message: "Tour tee",
    from: "tour@example.invalid", baseUrl, campaignId, subscriber, trackingAllowed: true,
  });
  const footer = mail.html.match(/href="([^"]+\/unsubscribe\?token=[^"]+)"/)?.[1] ?? "";
  expect(footer).toBe(baseUrl + "/unsubscribe?token=" + subscriber.unsubscribe_token);
  expect(mail.listUnsubscribe).toBe(baseUrl + "/api/unsubscribe?token=" + subscriber.unsubscribe_token);
  return {
    pixel: mail.html.match(/src="([^"]+\/api\/track\/open\?[^"]+)"/)?.[1] ?? "",
    productLink: mail.html.match(/href="([^"]+\/api\/track\/click\?[^"]+)"/)?.[1] ?? "",
    downloadLink: buildTrackedLeadMagnetUrl({
      appUrl: baseUrl, subscriberId: subscriber.id, leadUrl: download, leadTitle: "Tour dates",
    }),
    token: new URL(footer).searchParams.get("token"),
    oneClick: mail.listUnsubscribe,
  };
}

// Invoke the handlers directly. Never follow redirects or hand the message to a provider.
async function readMail(mail: ReturnType<typeof render>) {
  const pixel = await openPixel(new NextRequest(mail.pixel));
  expect(pixel.status).toBe(200);
  expect(pixel.headers.get("content-type")).toBe("image/gif");
  for (const [link, destination] of [[mail.productLink, product], [mail.downloadLink, download]]) {
    const response = await click(new NextRequest(link));
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(destination);
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  }
}

async function confirmSignup(token: string, status: string) {
  const response = await confirm(new NextRequest(baseUrl + "/api/confirm", {
    method: "POST", headers: formHeaders, body: new URLSearchParams({ token }).toString(),
  }));
  expect(response.status).toBe(303);
  expect(response.headers.get("location")).toBe(baseUrl + "/confirmed?status=" + status);
}

function preference(body: object) {
  return unsubscribe(new NextRequest(baseUrl + "/api/unsubscribe", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  }));
}

function oneClick(url: string) {
  return unsubscribe(new NextRequest(url, {
    method: "POST", headers: formHeaders, body: "List-Unsubscribe=One-Click",
  }));
}

test.runIf(process.env.RC_LOCAL_ERASURE === "1")("old mail cannot track or change a new signup at the same address", async () => {
  expect(process.env.GITHUB_ACTIONS).toBe("true");
  expect(process.env.SUPABASE_URL).toMatch(/^http:\/\/(127\.0\.0\.1|localhost):\d+$/);
  const container = execFileSync("docker", ["ps", "--filter", "name=supabase_db_", "--format", "{{.Names}}"],
    { encoding: "utf8" }).trim();
  expect(container).toMatch(/^supabase_db_[a-zA-Z0-9_-]+$/);
  vi.stubEnv("JWT_SECRET", randomUUID() + randomUUID());
  const db = getSupabaseClient();
  const org = randomUUID(), workspace = randomUUID(), campaign = randomUUID();
  const email = "reader@example.invalid";
  await db.from("organizations").insert({ id: org, name: "Local mail" }).throwOnError();
  await db.from("clients").insert({
    id: workspace, org_id: org, name: "Tour", slug: workspace, sandbox_mode: true,
  }).throwOnError();
  const unopened = randomUUID();
  await db.from("campaigns").insert([campaign, unopened].map(id => ({
    id, workspace_id: workspace, subject: "Tour", editor_html: editor, channel: "email",
  }))).throwOnError();

  async function signup(id: string) {
    const { data } = await db.from("subscribers").insert({
      id, workspace_id: workspace, email, confirmed: false, suppressed: false,
      consented_at: new Date().toISOString(), consent_email_marketing: true, consent_analytics_tracking: true,
    }).select().single().throwOnError();
    return data;
  }
  async function contacts() {
    const { data } = await db.from("subscribers").select().eq("workspace_id", workspace).throwOnError();
    return data;
  }
  async function history() {
    // Include downloads, which have no campaign, and any unexpected detached rows.
    const { data } = await db.from("campaign_events").select().eq("workspace_id", workspace)
      .order("id").throwOnError();
    return data;
  }
  function tracked(id: string) {
    return [
      expect.objectContaining({ subscriber_id: id, email, event_type: "open", campaign_id: campaign }),
      expect.objectContaining({ subscriber_id: id, email, event_type: "click", campaign_id: campaign, url: product }),
      expect.objectContaining({ subscriber_id: id, email, event_type: "click", campaign_id: null, url: download }),
    ];
  }

  const oldId = randomUUID();
  const original = await signup(oldId);
  await confirmSignup(original.confirmation_token, "ok");
  const old = render(original, campaign);
  await readMail(old);
  const before = await history();
  expect(before).toHaveLength(3);
  expect(before).toEqual(expect.arrayContaining(tracked(oldId)));

  // scripts/test-contact-erasure.py installs this function only on the disposable runner.
  const result = execFileSync("docker", ["exec", "-i", container, "psql", "-XqAt", "-U", "postgres",
    "-d", "postgres", "-v", "ON_ERROR_STOP=1"], {
    input: `SET ROLE service_role; SELECT public.test_erase_contact('${workspace}','${oldId}','fixture');`,
    encoding: "utf8", timeout: 10000,
  });
  expect(result.trim()).toBe("deleted");
  expect(await contacts()).toEqual([]);
  const redacted = await history();
  expect(redacted).toEqual(before.map(row => ({
    ...row, subscriber_id: null, email: "deleted@redacted.local", url: null, metadata: { gdpr_erased: true },
  })));

  const current = await signup(randomUUID());
  await confirmSignup(original.confirmation_token, "invalid");
  expect(await contacts()).toEqual([current]);
  await confirmSignup(current.confirmation_token, "ok");
  const active = { ...current, confirmed: true };
  expect(await contacts()).toEqual([active]);
  for (let retry = 0; retry < 2; retry++) {
    await readMail(old);
    expect((await oneClick(old.oneClick)).status).toBe(404);
    const staleFooter = await preference({ token: old.token });
    expect(await staleFooter.json()).toEqual({ ok: true, removed: false });
    expect((await preference({ action: "disable_tracking", tracking_token: old.token })).status).toBe(404);
    expect(await contacts()).toEqual([active]);
    expect(await history()).toEqual(redacted);
  }

  const fresh = render(active, campaign);
  await readMail(fresh);
  await openPixel(new NextRequest(fresh.pixel));
  const after = await history();
  expect(after).toHaveLength(6);
  expect(after).toEqual(expect.arrayContaining([...redacted, ...tracked(current.id)]));
  // A second campaign has no prior open, so deduplication cannot mask an ignored opt-out.
  const unread = render(active, unopened);
  const optOut = await preference({ action: "disable_tracking", tracking_token: fresh.token });
  expect(await optOut.json()).toEqual({ tracking_disabled: true });
  expect(await contacts()).toEqual([{ ...active, consent_analytics_tracking: false }]);
  await readMail(unread);
  expect(await history()).toEqual(after);
  expect((await oneClick(fresh.oneClick)).status).toBe(200);
  const unsubscribed = await contacts();
  expect(unsubscribed).toEqual([expect.objectContaining({
    id: current.id, suppressed: true, suppressed_reason: "unsubscribe", suppressed_at: expect.any(String),
    consent_email_marketing: false, consent_analytics_tracking: false,
  })]);
  expect((await oneClick(fresh.oneClick)).status).toBe(200);
  const validFooter = await preference({ token: fresh.token });
  expect(await validFooter.json()).toEqual({ ok: true, removed: true });
  expect(await contacts()).toEqual(unsubscribed);
  expect(await history()).toEqual(after);
}, 30000);
