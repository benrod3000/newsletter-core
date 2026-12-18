import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { signTracking, verifyTracking, trackedDestination } from "../tracking-signature";
import { injectTracking } from "../campaign-tracking";
import { buildTrackedLeadMagnetUrl } from "../email/lead-magnet";
import { buildWebVersionUrl } from "../campaign-personalization";
import { buildRecipientEmail } from "../email/recipient-email";

const mocks = vi.hoisted(() => ({ client: vi.fn(), limit: vi.fn() }));
vi.mock("@/lib/supabase", () => ({ getSupabaseClient: mocks.client }));
vi.mock("@/lib/rate-limit", () => ({ rateLimit: mocks.limit }));
vi.mock("@/lib/email-sender", () => ({ sendEmail: vi.fn(), resolveTransactionalConfig: vi.fn() }));
import { GET as review, POST as confirm } from "../../../app/api/confirm/route";
import { POST as retired, OPTIONS } from "../../../app/api/subscribe/route";
import { GET as click } from "../../../app/api/track/click/route";
import { GET as open } from "../../../app/api/track/open/route";
import { GET as web } from "../../../app/web/[id]/route";

const BASE = "https://api.example.test";
const S = "11111111-1111-4111-8111-111111111111";
const C = "22222222-2222-4222-8222-222222222222";
const DEST = "https://example.test/file?q=a%26b";
const req = (path: string) => new NextRequest(BASE + path);
function confirmation() {
  return new NextRequest(BASE + "/api/confirm", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: "token=" + S,
  });
}
function query(result: object) {
  const builder = {
    select: vi.fn(), eq: vi.fn(), update: vi.fn(), insert: vi.fn(), maybeSingle: vi.fn(),
  };
  builder.select.mockReturnValue(builder);
  builder.eq.mockReturnValue(builder);
  builder.update.mockReturnValue(builder);
  builder.insert.mockResolvedValue(result);
  builder.maybeSingle.mockResolvedValue(result);
  return Object.assign(builder, { then: (resolve: (v: object) => unknown) => Promise.resolve(result).then(resolve) });
}
function database(...queries: ReturnType<typeof query>[]) {
  const from = vi.fn();
  for (const q of queries) from.mockReturnValueOnce(q);
  mocks.client.mockReturnValue({ from });
  return from;
}
beforeEach(() => {
  vi.stubEnv("JWT_SECRET", "test-attribution-secret");
  mocks.client.mockReset();
  mocks.client.mockImplementation(() => { throw new Error("unexpected database call"); });
  mocks.limit.mockReset();
  mocks.limit.mockResolvedValue({ allowed: true });
});
afterEach(() => { vi.unstubAllEnvs(); });

describe("retired signup and confirmation", () => {
  it("returns gone and handles preflight without database or rate limit", async () => {
    expect((await retired()).status).toBe(410);
    expect((await OPTIONS()).status).toBe(204);
    expect(mocks.client).not.toHaveBeenCalled();
    expect(mocks.limit).not.toHaveBeenCalled();
  });
  it("GET renders a review only and ignores supplied download data", async () => {
    const res = await review(req("/api/confirm?token=" + S + "&lead_url=https://outside.test/"));
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('method="post"');
    expect(html).toContain(S);
    expect(html).not.toContain("outside.test");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(mocks.client).not.toHaveBeenCalled();
  });
  it("confirms only a currently eligible pending subscription", async () => {
    const q = query({ data: [{ id: S }], error: null });
    database(q);
    const res = await confirm(confirmation());
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(BASE + "/confirmed?status=ok");
    expect(q.update).toHaveBeenCalledWith({ confirmed: true });
    expect(q.eq.mock.calls).toEqual([["confirmation_token", S], ["confirmed", false], ["suppressed", false], ["consent_email_marketing", true]]);
  });
  it.each([
    [true, true, false, "inactive"],
    [false, false, false, "inactive"],
    [false, true, true, "already"],
    [false, true, false, "error"],
  ] as const)("handles suppression %s, permission %s, confirmed %s", async (suppressed, consent, confirmed, status) => {
    const current = query({ data: { confirmed, suppressed, consent_email_marketing: consent }, error: null });
    database(query({ data: [], error: null }), current);
    expect((await confirm(confirmation())).headers.get("location")).toBe(BASE + "/confirmed?status=" + status);
    expect(current.update).not.toHaveBeenCalled();
  });
  it("denies confirmation when rate limiting cannot permit it", async () => {
    mocks.limit.mockResolvedValue({ allowed: false });
    expect((await confirm(confirmation())).headers.get("location")).toContain("status=rate_limited");
    expect(mocks.client).not.toHaveBeenCalled();
  });
  it("returns an error when the update fails", async () => {
    database(query({ data: null, error: {} }));
    expect((await confirm(confirmation())).headers.get("location")).toContain("status=error");
  });
});

describe("public web copy", () => {
  it("never fetches a recipient, even with a legacy identifier", async () => {
    const campaign = query({ data: { id: C, status: "sent", subject: "Test", editor_html: "<p>Hello {{ first_name | friend }} {{ email }}</p>", editor_css: "", workspace_id: C }, error: null });
    const from = database(campaign, query({ data: null, error: null }));
    const res = await web(req("/web/" + C + "?s=" + S), { params: Promise.resolve({ id: C }) });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Hello friend");
    expect(html).not.toContain(S);
    expect(html).not.toContain("/api/track/");
    expect(html).not.toContain("{{ unsubscribe_url }}");
    expect(from.mock.calls).toEqual([["campaigns"], ["clients"]]);
    expect(buildWebVersionUrl(BASE, C)).toBe(BASE + "/web/" + C);
  });
  it("keeps drafts private", async () => {
    database(query({ data: { status: "draft" } }));
    expect((await web(req("/web/" + C), { params: Promise.resolve({ id: C }) })).status).toBe(404);
  });
});

describe("attribution", () => {
  it("binds destination, recipient, type and campaign", () => {
    const sig = signTracking("campaign-click", C, S, DEST);
    expect(verifyTracking(sig, "campaign-click", C, S, DEST)).toBe(true);
    expect(verifyTracking(sig, "campaign-click", C, S, DEST + "x")).toBe(false);
    expect(verifyTracking(sig, "campaign-click", C, C, DEST)).toBe(false);
    expect(verifyTracking(sig, "campaign-open", C, S)).toBe(false);
  });
  it("preserves literal destination encoding and rejects unsafe links", () => {
    expect(trackedDestination(DEST)).toBe(DEST);
    expect(trackedDestination(encodeURIComponent(DEST))).toBe(DEST);
    expect(trackedDestination("javascript:alert(1)")).toBeNull();
    expect(trackedDestination("https://u:p@example.test/")).toBeNull();
  });
  it("does not embed trackers without a signing key", () => {
    vi.stubEnv("JWT_SECRET", "");
    const html = '<a href="https://example.test">Link</a>';
    expect(injectTracking(html, C, S, BASE)).toBe(html);
    expect(buildTrackedLeadMagnetUrl({ appUrl: BASE, subscriberId: S, leadUrl: DEST })).toBe(DEST);
  });
  it("requires opt-in before embedding personalized tracking", () => {
    const params = {
      baseHtml: '<a href="https://example.test">{{ first_name }}</a>', subject: "Test", message: "Test",
      from: "sender@example.test", baseUrl: BASE, campaignId: C,
      subscriber: { id: S, email: "someone@example.test", first_name: "Sam", last_name: null,
        date_of_birth: null, phone_number: null, city: null, region: null, country: null, unsubscribe_token: S },
    };
    const email = buildRecipientEmail(params);
    expect(email.html).toContain("Sam");
    expect(email.html).not.toContain("/api/track/");
    expect(buildRecipientEmail({ ...params, trackingAllowed: true }).html).toContain("/api/track/open");
  });
  it("lets legacy links navigate without recording", async () => {
    const res = await click(req("/api/track/click?c=" + C + "&s=" + S + "&u=" + encodeURIComponent(DEST)));
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(DEST);
    expect((await open(req("/api/track/open?c=" + C + "&s=" + S))).status).toBe(200);
    expect(mocks.client).not.toHaveBeenCalled();
    expect(mocks.limit).not.toHaveBeenCalled();
  });
  it("rejects an invalid destination before rate limiting", async () => {
    expect((await click(req("/api/track/click?u=javascript%3Aalert(1)"))).status).toBe(400);
    expect(mocks.limit).not.toHaveBeenCalled();
  });
  it("records a signed workspace-scoped click without modifying location", async () => {
    const sub = query({ data: { email: "sample@example.test", workspace_id: C }, error: null });
    const campaign = query({ data: { id: C }, error: null });
    const event = query({ error: null });
    database(sub, campaign, event);
    const html = injectTracking('<a href="' + DEST + '">Link</a>', C, S, BASE);
    const res = await click(new NextRequest(html.split('"')[1]));
    expect(res.status).toBe(302);
    expect(sub.eq.mock.calls).toContainEqual(["consent_analytics_tracking", true]);
    expect(sub.eq.mock.calls).toContainEqual(["suppressed", false]);
    expect(campaign.eq.mock.calls).toContainEqual(["workspace_id", C]);
    expect(sub.update).not.toHaveBeenCalled();
    expect(event.insert).toHaveBeenCalledWith(expect.objectContaining({ url: DEST, metadata: { tracking_kind: null, lead_title: null } }));
  });
  it("skips signed open recording when permission is unavailable", async () => {
    const from = database(query({ data: null, error: null }));
    const sig = signTracking("campaign-open", C, S);
    expect((await open(req("/api/track/open?c=" + C + "&s=" + S + "&sig=" + sig))).status).toBe(200);
    expect(from.mock.calls).toEqual([["subscribers"]]);
  });
  it("attributes the requested download only with its original signature", async () => {
    const file = buildTrackedLeadMagnetUrl({ appUrl: BASE, subscriberId: S, leadUrl: DEST, leadTitle: "File" });
    const event = query({ error: null });
    database(query({ data: { email: "sample@example.test", workspace_id: C } }), event);
    await click(new NextRequest(file.replace("title=File", "title=Changed")));
    expect(mocks.client).not.toHaveBeenCalled();
    expect((await click(new NextRequest(file))).headers.get("location")).toBe(DEST);
    expect(event.insert).toHaveBeenCalledWith(expect.objectContaining({ campaign_id: null, metadata: { tracking_kind: "lead_magnet", lead_title: "File" } }));
  });
});
