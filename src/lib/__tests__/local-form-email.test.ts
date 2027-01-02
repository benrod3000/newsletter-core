import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { expect, test, vi } from "vitest";
import { getSupabaseClient } from "../supabase";
import { POST as submit } from "../../../app/api/public/forms/[id]/submit/route";
import { GET as open } from "../../../app/api/track/open/route";
import { GET as click } from "../../../app/api/track/click/route";
import { POST as preference } from "../../../app/api/unsubscribe/route";

const transport = vi.hoisted(() => vi.fn());
vi.mock("../email-sender", () => ({
  resolveTransactionalConfig: () => ({ ok: true, from: "sender@example.invalid", config: {} }),
  sendEmail: transport,
}));

// Only the provider is replaced. Render the file email and exercise its real
// links, matching by submission even when an address requests the file twice.
test.runIf(process.env.RC_LOCAL_ERASURE === "1")("form email receipts isolate requests, first signals and withdrawal", async () => {
  expect(process.env.GITHUB_ACTIONS).toBe("true");
  expect(process.env.SUPABASE_URL).toMatch(/^http:\/\/(127\.0\.0\.1|localhost):\d+$/);
  vi.stubEnv("JWT_SECRET", randomUUID() + randomUUID());
  const db = getSupabaseClient();
  const org = randomUUID(), ws = randomUUID(), widget = randomUUID();
  const url = "https://example.invalid/resume.pdf";
  await db.from("organizations").insert({ id: org, name: "Local email" }).throwOnError();
  await db.from("clients").insert({ id: ws, org_id: org, name: "Local", slug: ws, sandbox_mode: false }).throwOnError();
  await db.from("widgets").insert({ id: widget, workspace_id: ws, name: "Resume", slug: widget,
    type: "lead_magnet", download_url: url, is_active: true, subscribe_to_list: false, collect_location: false }).throwOnError();
  const endpoint = "https://example.invalid/api/public/forms/" + widget + "/submit";
  transport.mockResolvedValue(true);
  async function request(attempt: string, measure: boolean) {
    const res = await submit(new NextRequest(endpoint, {
      method: "POST", headers: { "content-type": "application/json", host: "example.invalid" },
      body: JSON.stringify({ email: "fan@example.invalid", attempt_id: attempt, permission_version: "capture-analytics-v1",
        displayed_subscription: false, analytics_consent: false, ...(measure ? { download_measurement: "download-v1" } : {}) }),
    }), { params: Promise.resolve({ id: widget }) });
    expect(res.status).toBe(200);
    return res.json();
  }
  async function rows() {
    const { data } = await db.from("widget_submissions")
      .select("id,email_status,email_status_at,email_measurement,email_first_open_at,email_first_click_at")
      .eq("workspace_id", ws).order("created_at").throwOnError();
    return data;
  }
  function links(index: number) {
    const html = transport.mock.calls[index][0].html as string;
    const read = (pattern: RegExp) => new URL((html.match(pattern)?.[1] ?? "").replaceAll("&amp;", "&"));
    return { pixel: read(/src="([^"]+\/api\/track\/open\?[^"]+)"/),
      download: read(/href="([^"]+\/api\/track\/click\?[^"]+)"/) };
  }
  const first = randomUUID();
  expect(await request(first, false)).toMatchObject({ email_sent: true });
  expect(await request(first, false)).toMatchObject({ replayed: true });
  expect(transport).toHaveBeenCalledTimes(1);
  expect(transport.mock.calls[0][0].html).toContain(url);
  expect(transport.mock.calls[0][0].html).not.toContain("/api/track/");
  expect(await request(randomUUID(), true)).toMatchObject({ email_sent: true });
  expect(await request(randomUUID(), true)).toMatchObject({ email_sent: true });
  const initial = await rows();
  expect(initial).toHaveLength(3);
  expect(initial[0]).toMatchObject({ email_status: "accepted", email_status_at: expect.any(String), email_measurement: "off" });
  const a = links(1), b = links(2);
  expect(a.pixel.searchParams.get("f")).toBe(initial[1].id);
  expect(b.download.searchParams.get("f")).toBe(initial[2].id);
  const altered = new URL(a.pixel);
  altered.searchParams.set("f", initial[2].id);
  expect((await open(new NextRequest(altered))).status).toBe(200);
  expect(await rows()).toEqual(initial);
  const view = () => open(new NextRequest(a.pixel));
  const follow = () => click(new NextRequest(a.download));
  expect((await view()).headers.get("content-type")).toBe("image/gif");
  expect((await follow()).headers.get("location")).toBe(url);
  const observed = await rows();
  expect(observed[1]).toMatchObject({ email_measurement: "download_v1", email_first_open_at: expect.any(String),
    email_first_click_at: expect.any(String) });
  expect(observed[0]).toEqual(initial[0]);
  expect(observed[2]).toEqual(initial[2]);
  await Promise.all([view(), follow(), follow()]);
  expect(await rows()).toEqual(observed);
  const { data: subscriber } = await db.from("subscribers")
    .select("id,unsubscribe_token,consent_email_marketing,consent_analytics_tracking")
    .eq("workspace_id", ws).single().throwOnError();
  expect(subscriber).toMatchObject({ consent_analytics_tracking: false, consent_email_marketing: false });
  const disabled = await preference(new NextRequest("https://example.invalid/api/unsubscribe", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "disable_tracking", tracking_token: subscriber.unsubscribe_token }),
  }));
  expect(disabled.status).toBe(200);
  await open(new NextRequest(b.pixel));
  expect((await click(new NextRequest(b.download))).headers.get("location")).toBe(url);
  const stopped = await rows();
  expect(stopped[2]).toEqual({ ...initial[2], email_measurement: "withdrawn" });
  expect(stopped[1]).toEqual({ ...observed[1], email_measurement: "withdrawn" });
  const { data: events } = await db.from("campaign_events").select("id").eq("workspace_id", ws).throwOnError();
  expect(events).toEqual([]);

  transport.mockResolvedValueOnce(false);
  const uncertain = randomUUID();
  expect(await request(uncertain, false)).toMatchObject({ email_sent: false });
  expect(await request(uncertain, false)).toMatchObject({ replayed: true });
  expect((await rows())[3].email_status).toBe("unconfirmed");
  await db.from("subscribers").update({ suppressed: true }).eq("id", subscriber.id).throwOnError();
  await request(randomUUID(), true);
  expect((await rows())[4]).toMatchObject({ email_status: "not_sent", email_measurement: "off" });
  expect(transport).toHaveBeenCalledTimes(4);
}, 30000);
