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

test.runIf(process.env.RC_LOCAL_CAPTURE === "1")("CSV import and filtered export preserve suppression and workspace boundaries", async () => {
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
    { workspace_id: ws, email: "Fan@Example.invalid", suppressed_reason: "unsubscribe", suppressed: true, consent_email_marketing: false },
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
    expect(data).toContainEqual({ email: "Fan@Example.invalid", suppressed: true, consent_email_marketing: false });

    const { GET: exportCsv } = await import("../../../app/api/clients/[workspaceId]/subscribers/export/route");
    const download = (query: string, workspaceId = ws) => exportCsv(
      new NextRequest("http://localhost/export?" + query, { headers: { Authorization: "Bearer " + token } }),
      { params: Promise.resolve({ workspaceId }) }
    );
    // Fixture values have no delimiters. Escaping special values is tested separately.
    async function exported(query: string) {
      const response = await download(query);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/csv");
      expect(response.headers.get("cache-control")).toContain("no-store");
      const [header, ...rows] = (await response.text()).trimEnd().split("\n");
      const keys = header.split(",");
      return rows.map(line => {
        const values = line.split(",");
        expect(values).toHaveLength(keys.length);
        return Object.fromEntries(keys.map((key, i) => [key, values[i]]));
      });
    }
    const optedOut = await exported("status=unsubscribed&search=fan");
    expect(optedOut).toHaveLength(1);
    expect(optedOut[0]).toMatchObject({
      email: "Fan@Example.invalid", status: "suppressed", consent_email_marketing: "false"
    });
    const confirmed = await exported("status=confirmed&search=fan");
    expect(confirmed).toHaveLength(1);
    expect(confirmed[0]).toMatchObject({
      email: "fan+show@example.invalid", status: "confirmed", consent_email_marketing: "true"
    });
    expect(await exported("status=suppressed&search=tour")).toEqual([]);
    expect(await exported("search=tour")).toHaveLength(1);
    expect((await download("status=confirmed&status=suppressed")).status).toBe(400);
    expect(confirmed[0]).not.toHaveProperty("unsubscribe_token");
    const keep = randomUUID(), drop = randomUUID();
    await db.from("subscribers").insert([
      { id: keep, workspace_id: ws, email: "keep@example.invalid", suppressed: false, consent_email_marketing: false },
      { id: drop, workspace_id: ws, email: "drop@example.invalid", suppressed: false, consent_email_marketing: true },
    ]).throwOnError();
    const { DELETE: one } = await import("../../../app/api/clients/[workspaceId]/subscribers/[id]/route");
    const { DELETE: many } = await import("../../../app/api/clients/[workspaceId]/subscribers/route");
    const del = (ids?: string[]) => new NextRequest("http://localhost/subscribers", {
      method: "DELETE", headers: { Authorization: "Bearer " + token, "content-type": "application/json" },
      body: ids ? JSON.stringify({ ids }) : undefined,
    });
    expect((await one(del(), { params: Promise.resolve({ workspaceId: ws, id: keep }) })).status).toBe(409);
    const mixed = await many(del([keep,drop]), { params: Promise.resolve({ workspaceId: ws }) });
    expect(await mixed.json()).toMatchObject({ deleted: 1, deletedIds: [drop] });
    expect(await run(false, "KEEP@example.invalid")).toBe(0);
    expect(await run(true, "keep@example.invalid")).toBe(0);
    const retained = await db.from("subscribers").select("id,consent_email_marketing")
      .eq("workspace_id",ws).eq("id",keep).single().throwOnError();
    expect(retained.data).toEqual({id:keep,consent_email_marketing:false});

    const viewer = randomUUID();
    const viewerEmail = "viewer@example.invalid";
    await db.from("workspace_users").insert({id:viewer,workspace_id:ws,email:viewerEmail,
      password_hash:"disabled",role:"viewer",is_active:true}).throwOnError();
    const viewToken = createClientJWT(ws,viewer,viewerEmail,"viewer");
    const forbidden = await exportCsv(new NextRequest("http://localhost/export?search=fan",
      {headers:{Authorization:"Bearer "+viewToken}}), {params:Promise.resolve({workspaceId:ws})});
    expect(forbidden.status).toBe(403);
    expect(await forbidden.text()).not.toContain("Fan@Example.invalid");
    const denied = await download("", other);
    expect([401, 403, 404]).toContain(denied.status);
    expect(await denied.text()).not.toContain("Tour@Example.invalid");
  } finally {
    vi.unstubAllEnvs();
  }
}, 30000);


test.runIf(process.env.RC_LOCAL_CAPTURE === "1")("verified OAuth callbacks share one new organization and honor account restrictions", async () => {
  expect(process.env.GITHUB_ACTIONS).toBe("true");
  const base = process.env.SUPABASE_URL!;
  expect(base).toMatch(/^http:\/\/(127\.0\.0\.1|localhost):\d+$/);
  const db = getSupabaseClient();
  const { GET: google } = await import("../../../app/api/auth/oauth/google/callback/route");
  const { GET: github } = await import("../../../app/api/auth/oauth/github/callback/route");
  const name = "Member" + randomUUID().slice(0,8);
  const email = name.toLowerCase() + "@example.invalid";
  const original = globalThis.fetch;
  const calls: string[] = [];
  const providers = new Map<string, unknown>([
    ["https://oauth2.googleapis.com/token", {access_token:"fixture"}],
    ["https://www.googleapis.com/oauth2/v2/userinfo", {email:email.toUpperCase(),verified_email:true,name}],
    ["https://github.com/login/oauth/access_token", {access_token:"fixture"}],
    ["https://api.github.com/user", {name,login:name}],
    ["https://api.github.com/user/emails", [{email,verified:true,primary:true}]],
  ]);
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (new URL(url).origin === base) return original(input, init);
    if (!providers.has(url)) throw new Error("Unexpected provider call");
    calls.push(url);
    return Response.json(providers.get(url));
  });
  const request = (query: string) => new NextRequest("http://localhost/callback?" + query,
    {headers:{cookie:"oauth_state=fixture"}});
  async function login(route: typeof google, expectedEmail = email) {
    const response = await route(request("state=fixture&code=synthetic"));
    const location = new URL(response.headers.get("location")!);
    const fields = new URLSearchParams(location.hash.slice(1));
    expect(location.pathname).toBe("/oauth/callback");
    expect(fields.has("token")).toBe(true);
    expect(fields.get("role")).toBe("owner");
    expect(fields.get("email")).toBe(expectedEmail);
    return { workspace: fields.get("workspaceId"), token: fields.get("token") };
  }
  try {
    for (const route of [google, github]) {
      const cancelled = await route(request("state=fixture&error=access_denied"));
      expect(cancelled.headers.get("location")).toMatch(/login\?oauth_error=access_denied$/);
      const invalid = await route(request("state=wrong&code=synthetic"));
      expect(invalid.headers.get("location")).toMatch(/login\?oauth_error=csrf$/);
    }
    expect(calls).toHaveLength(0);
    const [first, second] = await Promise.all([login(google), login(github)]);
    expect(first.workspace).toBeTruthy();
    expect(second.workspace).toBe(first.workspace);
    const returning = await login(github);
    expect(returning.workspace).toBe(first.workspace);
    const { data: org } = await db.from("organizations").select("id").eq("name",name+"'s Workspace").single().throwOnError();
    const { data: ws } = await db.from("clients").select("id").eq("org_id",org.id).single().throwOnError();
    expect(ws.id).toBe(first.workspace);
    const { data: owner } = await db.from("workspace_users").select("workspace_id,role").eq("email",email).single().throwOnError();
    expect(owner).toEqual({workspace_id:first.workspace,role:"owner"});

    // Exercise the actual session issued by the callback, not a hand-built test token.
    const campaigns = await import("../../../app/api/clients/[workspaceId]/campaigns/route");
    const url = "http://localhost/api/clients/" + ws.id + "/campaigns";
    const params = { params: Promise.resolve({ workspaceId: ws.id }) };
    const fields = {title:"Los Angeles dates",subject:"Los Angeles dates",audience:"confirmed",
      editor_html:"<p>The first show is on Friday.</p>"};
    const created = await campaigns.POST(new NextRequest(url, {
      method:"POST", headers:{Authorization:"Bearer " + first.token,"content-type":"application/json"},
      body:JSON.stringify(fields)
    }), params);
    expect(created.status).toBe(201);
    const row = await created.json();
    expect(row).toMatchObject({...fields,id:expect.any(String),status:"draft",sent_count:0});
    const listed = await campaigns.GET(new NextRequest(url, {
      headers:{Authorization:"Bearer " + returning.token}
    }), params);
    expect(listed.status).toBe(200);
    expect(await listed.json()).toMatchObject({total:1,campaigns:[{...fields,id:row.id,status:"draft"}]});
    // Two distinct verified identities, each with its own draft and returning session.
    const otherName = "Member" + randomUUID().slice(0,8);
    const otherEmail = otherName.toLowerCase() + "@example.invalid";
    const googleProfile = "https://www.googleapis.com/oauth2/v2/userinfo";
    const originalProfile = providers.get(googleProfile);
    providers.set(googleProfile, { email: otherEmail, verified_email: true, name: otherName });
    const other = await login(google, otherEmail);
    const otherReturning = await login(google, otherEmail);
    providers.set(googleProfile, originalProfile);
    expect(other.workspace).toBeTruthy();
    expect(other.workspace).not.toBe(ws.id);
    expect(otherReturning.workspace).toBe(other.workspace);
    const otherFields = { ...fields, title: "San Diego dates", subject: "San Diego dates",
      editor_html: "<p>The second show is on Sunday.</p>" };
    const otherUrl = "http://localhost/api/clients/" + other.workspace + "/campaigns";
    const otherParams = { params: Promise.resolve({ workspaceId: other.workspace! }) };
    const otherCreated = await campaigns.POST(new NextRequest(otherUrl, {
      method: "POST", headers: { Authorization: "Bearer " + other.token, "content-type": "application/json" },
      body: JSON.stringify(otherFields),
    }), otherParams);
    expect(otherCreated.status).toBe(201);
    const otherRow = await otherCreated.json();
    expect(otherRow).toMatchObject({ ...otherFields, id: expect.any(String), status: "draft", sent_count: 0 });
    expect(otherRow.id).not.toBe(row.id);
    for (const account of [
      { session: returning, own: url, params, draft: row, foreign: otherUrl, foreignParams: otherParams, foreignDraft: otherRow },
      { session: otherReturning, own: otherUrl, params: otherParams, draft: otherRow, foreign: url, foreignParams: params, foreignDraft: row },
    ]) {
      const headers = { Authorization: "Bearer " + account.session.token };
      const denied = await campaigns.GET(new NextRequest(account.foreign, { headers }), account.foreignParams);
      expect([401, 403, 404]).toContain(denied.status);
      const body = await denied.text();
      expect(body).not.toContain(account.foreignDraft.id);
      expect(body).not.toContain(account.foreignDraft.subject);
      const own = await campaigns.GET(new NextRequest(account.own, { headers }), account.params);
      expect(own.status).toBe(200);
      expect(await own.json()).toMatchObject({ total: 1, campaigns: [
        { id: account.draft.id, subject: account.draft.subject, status: "draft" },
      ] });
    }
    const {count} = await db.from("campaign_jobs").select("id",{head:true,count:"exact"})
      .in("campaign_id",[row.id, otherRow.id]).throwOnError();
    expect(count).toBe(0);
    await db.from("workspace_users").update({totp_enabled:true}).eq("email",email).throwOnError();
    const challenge = await google(request("state=fixture&code=synthetic"));
    const pending = new URLSearchParams(new URL(challenge.headers.get("location")!).hash.slice(1));
    expect(pending.get("requires_totp")).toBe("true");
    expect(pending.has("token")).toBe(false);
    expect(pending.has("partial_token")).toBe(true);
    const anon = process.env.SUPABASE_ANON_KEY!;
    const forbidden = await original(base+"/rest/v1/rpc/resolve_verified_oauth_member", {
      method:"POST", headers:{apikey:anon,Authorization:"Bearer "+anon,"Content-Type":"application/json"},
      body:JSON.stringify({p_email:email,p_name:name}),
    });
    expect([401,403,404]).toContain(forbidden.status);
  } finally {
    vi.unstubAllGlobals();
  }
}, 30000);

async function wordpressSignup(id: string, email: string, button: boolean) {
  const { spawn } = await import("node:child_process");
  const { createInterface } = await import("node:readline");
  const { GET: form } = await import("../../../app/api/public/forms/[id]/route");
  const root = process.env.RC_WORDPRESS_UI!;
  const child = spawn(root + "/browser/bin/python", ["../scripts/check-wordpress.py"], {
    cwd: root + "/dist",
    env: { NODE_ENV: "test", PATH: process.env.PATH, HOME: process.env.HOME, GITHUB_ACTIONS: "true",
      CHROME_BIN: process.env.CHROME_BIN, RC_PRESALE_WIDGET: id, RC_PRESALE_BUTTON: button ? "1" : "0" },
    stdio: ["pipe","pipe","inherit"], timeout: 210000,
  });
  const done = new Promise<number | null>(resolve => {
    child.once("error", () => resolve(null));
    child.once("close", resolve);
  });
  let submitted = "";
  const seen: string[] = [];
  const url = "http://localhost/api/public/forms/" + id;
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      if (!line.startsWith("VELOCE:")) continue;
      const [method, body] = JSON.parse(line.slice(7));
      expect(method).toBe(seen.length === 0 ? "GET" : "POST");
      seen.push(method);
      const params = { params: Promise.resolve({ id }) };
      if (method === "POST") {
        submitted = body;
        if (button) expect(JSON.parse(body).link_source).toBe("website");
        expect(JSON.parse(body)).toMatchObject({ email, displayed_subscription: true,
          analytics_consent: false, attempt_id: expect.any(String) });
      }
      const response = method === "GET"
        ? await form(new NextRequest(url), params)
        : await POST(new NextRequest(url + "/submit", { method: "POST",
            headers: { "content-type": "application/json" }, body }), params);
      const result = await response.json();
      child.stdin.write(JSON.stringify({ status: response.status, body: result }) + "\n");
      expect(response.status).toBe(200);
      if (method === "POST") expect(result).toMatchObject({ ok: true, email_sent: false });
    }
    expect(await done).toBe(0);
    expect(seen).toEqual(["GET","POST"]);
    return submitted;
  } finally {
    child.stdin.end();
    await done;
  }
}

async function presaleJourney(wordpress: boolean, button = false) {
  expect(process.env.GITHUB_ACTIONS).toBe("true");
  expect(process.env.SUPABASE_URL).toMatch(/^http:\/\/(127\.0\.0\.1|localhost):\d+$/);
  const db = getSupabaseClient();
  const org = randomUUID(), ws = randomUUID(), user = randomUUID(), list = randomUUID(), id = randomUUID();
  const email = "signup@example.invalid", owner = "pilot-owner@example.invalid";
  await db.from("organizations").insert({ id: org, name: "Pilot" }).throwOnError();
  await db.from("clients").insert({ id: ws, org_id: org, name: "Pilot", slug: ws, sandbox_mode: true }).throwOnError();
  await db.from("workspace_users").insert({ id: user, workspace_id: ws, email: owner,
    password_hash: "disabled", role: "owner", is_active: true }).throwOnError();
  await db.from("subscriber_lists").insert({ id: list, workspace_id: ws, name: "LA presale" }).throwOnError();
  await db.from("widgets").insert({ id, workspace_id: ws, list_id: list, name: "Tour", slug: id,
    ...(wordpress ? { type: "newsletter", headline: "LA studio", button_text: "Join list",
      success_message: "Signup received", size: "large" } :
      { type: "lead_magnet", download_url: "https://example.invalid/tour.pdf" }), is_active: true,
    subscribe_to_list: true, collect_location: false }).throwOnError();

  vi.mocked(sendLeadMagnetEmail).mockClear();
  const submit = (body: string) => POST(new NextRequest("http://localhost/api/public/forms/" + id + "/submit", {
    method: "POST", headers: { "content-type": "application/json" }, body,
  }), { params: Promise.resolve({ id }) });
  const original = wordpress ? await wordpressSignup(id, email, button) : JSON.stringify({
    attempt_id: randomUUID(), email, permission_version: "capture-analytics-v1",
    displayed_subscription: true, analytics_consent: false,
  });
  if (button) {
    const duplicate = await submit(original);
    expect(duplicate.status).toBe(200);
    expect(await duplicate.json()).toMatchObject({ ok: true, replayed: true });
    const saved = await db.from("widget_submissions").select("subscriber_id")
      .eq("workspace_id", ws).eq("widget_id", id).throwOnError();
    expect(saved.data).toHaveLength(1);
  }
  if (!wordpress) {
    const signup = await submit(original);
    expect(signup.status).toBe(200);
    expect(await signup.json()).toMatchObject({ ok: true, email_sent: false });
  }
  expect(sendLeadMagnetEmail).not.toHaveBeenCalled();

  const { POST: upload } = await import("../../../app/api/clients/[workspaceId]/subscribers/import/route");
  const { GET: download } = await import("../../../app/api/clients/[workspaceId]/subscribers/export/route");
  const { POST: draft } = await import("../../../app/api/clients/[workspaceId]/campaigns/route");
  const { GET: estimate } = await import("../../../app/api/clients/[workspaceId]/campaigns/[id]/audience-estimate/route");
  const params = { params: Promise.resolve({ workspaceId: ws }) };
  const headers = { Authorization: "Bearer " + createClientJWT(ws,user,owner,"owner"), "content-type": "application/json" };
  const request = (path: string, body?: object) => new NextRequest("http://localhost/api/clients/" + ws + path, {
    headers, ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
  });

  // Keep a contact outside the list as a control against an all-contacts fallback.
  const invited = "maya@example.invalid", withdrawn = "former@example.invalid";
  const outside = "outside@example.invalid";
  const { POST: add } = await import("../../../app/api/clients/[workspaceId]/subscriber-lists/[id]/members/route");
  const { POST: unsubscribe } = await import("../../../app/api/unsubscribe/route");
  const { parseAudience } = await import("../send-queue");
  const imported = await upload(request("/subscribers/import", {
    csv: ["email", email.toUpperCase(), invited, withdrawn, outside].join("\n"), confirmed: true, consent_confirmed: true,
  }), params);
  expect(imported.status).toBe(200);
  expect(await imported.json()).toMatchObject({ processed: 3, existing: 1 });
  const { data: contacts } = await db.from("subscribers").select("id,email,unsubscribe_token")
    .eq("workspace_id",ws).throwOnError();
  expect(contacts.map(row => row.email).sort()).toEqual([email, invited, withdrawn, outside].sort());
  const member = (address: string) => contacts.find(row => row.email === address)!;
  const added = await add(request("/subscriber-lists/" + list + "/members", {
    subscriber_ids: [member(invited).id, member(withdrawn).id],
  }), { params: Promise.resolve({ workspaceId: ws, id: list }) });
  expect(added.status).toBe(200);
  expect(await added.json()).toMatchObject({ ok: true, added: 2 });

  const optOut = await unsubscribe(new NextRequest("http://localhost/api/unsubscribe", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: member(withdrawn).unsubscribe_token }),
  }));
  expect(await optOut.json()).toMatchObject({ ok: true, removed: true });
  // A later file must not restore permission, even with different capitalization.
  const stale = await upload(request("/subscribers/import", {
    csv: "email\n" + withdrawn.toUpperCase(), confirmed: true, consent_confirmed: true,
  }), params);
  expect(stale.status).toBe(200);
  expect(await stale.json()).toMatchObject({ processed: 0, existing: 1 });
  const audience = "list:" + list;
  const created = await draft(request("/campaigns", { title: "LA presale", subject: "LA second night", audience,
    editor_html: "<p>Los Angeles dates</p>" }), params);
  expect(created.status).toBe(201);
  const campaign = await created.json();
  expect(campaign).toMatchObject({ audience, status: "draft", sent_count: 0 });
  const review = await estimate(request("/campaigns/" + campaign.id + "/audience-estimate"),
    { params: Promise.resolve({ workspaceId: ws, id: campaign.id }) });
  expect(review.status).toBe(200);
  expect(await review.json()).toMatchObject({ count: 2, audience, filters: { list_id: list } });
  const target = parseAudience(campaign.audience);
  const { data: eligible } = await db.rpc("campaign_audience", {
    p_workspace: ws, p_audience: target.audience, p_list_id: target.listId ?? undefined,
  }).throwOnError();
  expect(eligible.map(row => row.subscriber_id).sort()).toEqual([member(email).id, member(invited).id].sort());

  const exported = await download(request("/subscribers/export?list_id=" + list), params);
  expect(exported.status).toBe(200);
  const lines = (await exported.text()).trim().split(/\r?\n/);
  expect(lines).toHaveLength(4);
  const keys = lines[0].split(",");
  const records = lines.slice(1).map(line => {
    const values = line.split(",");
    return Object.fromEntries(keys.map((key,i) => [key, values[i]]));
  });
  expect(records.map(row => row.email).sort()).toEqual([email, invited, withdrawn].sort());
  expect(records.find(row => row.email === email)).toMatchObject({
    consent_email_marketing: "true", consent_analytics_tracking: "false", status: "confirmed",
  });
  expect(records.find(row => row.email === invited)).toMatchObject({
    consent_email_marketing: "true", status: "confirmed",
  });
  expect(records.find(row => row.email === withdrawn)).toMatchObject({
    consent_email_marketing: "false", status: "suppressed",
  });
  const all = await download(request("/subscribers/export"), params);
  expect(all.status).toBe(200);
  expect((await all.text()).trim().split(/\r?\n/).slice(1).map(line => line.split(",")[0]).sort())
    .toEqual([email, invited, withdrawn, outside].sort());
  // After the draft is saved, its original signup withdraws. Neither a browser
  // retry, a new form attempt nor a stale CSV is proof of renewed permission.
  const withdrawal = await unsubscribe(new NextRequest("http://localhost/api/unsubscribe", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: member(email).unsubscribe_token }),
  }));
  expect(await withdrawal.json()).toMatchObject({ ok: true, removed: true });
  // Reopen the saved button path after withdrawal using a fresh browser and
  // a new attempt. A success screen alone cannot establish eligibility.
  if (button) {
    const again = await wordpressSignup(id, email, true);
    expect(JSON.parse(again).attempt_id).not.toBe(JSON.parse(original).attempt_id);
    const rows = await db.from("subscribers").select("id,suppressed,consent_email_marketing,consent_analytics_tracking")
      .eq("workspace_id", ws).ilike("email", email).throwOnError();
    expect(rows.data).toEqual([{ id: member(email).id, suppressed: true,
      consent_email_marketing: false, consent_analytics_tracking: false }]);
  }
  const [retry, fresh, file] = await Promise.all([
    submit(original),
    submit(JSON.stringify({ ...JSON.parse(original), attempt_id: randomUUID(), email: email.toUpperCase() })),
    upload(request("/subscribers/import", {
      csv: "email\n" + email.toUpperCase(), confirmed: true, consent_confirmed: true,
    }), params),
  ]);
  expect([retry.status, fresh.status, file.status]).toEqual([200, 200, 200]);
  expect(await retry.json()).toMatchObject({ ok: true, replayed: true });
  expect(await fresh.json()).toMatchObject({ ok: true, email_sent: false });
  expect(await file.json()).toMatchObject({ processed: 0, existing: 1 });
  expect(sendLeadMagnetEmail).not.toHaveBeenCalled();
  const submissions = await db.from("widget_submissions").select("subscriber_id")
    .eq("workspace_id", ws).eq("widget_id", id).throwOnError();
  expect(submissions.data.map(row => row.subscriber_id)).toEqual(Array(button ? 3 : 2).fill(member(email).id));
  const after = await db.from("subscribers").select("id,suppressed,consent_email_marketing")
    .eq("workspace_id", ws).ilike("email", email).throwOnError();
  expect(after.data).toEqual([{ id: member(email).id, suppressed: true, consent_email_marketing: false }]);
  const updated = await estimate(request("/campaigns/" + campaign.id + "/audience-estimate"),
    { params: Promise.resolve({ workspaceId: ws, id: campaign.id }) });
  expect(updated.status).toBe(200);
  expect(await updated.json()).toMatchObject({ count: 1, audience, filters: { list_id: list } });
  const remaining = await db.rpc("campaign_audience", {
    p_workspace: ws, p_audience: target.audience, p_list_id: target.listId ?? undefined,
  }).throwOnError();
  expect(remaining.data.map(row => row.subscriber_id)).toEqual([member(invited).id]);
  const { count } = await db.from("campaign_jobs").select("id", { head: true, count: "exact" })
    .eq("campaign_id", campaign.id).throwOnError();
  expect(count).toBe(0);
}

test.runIf(process.env.RC_LOCAL_CAPTURE === "1")("LA presale: signup, import, opt-out, list draft and export agree by address",
  () => presaleJourney(false), 30000);
test.runIf(process.env.RC_LOCAL_CAPTURE === "1" && !!process.env.RC_WORDPRESS_UI)(
  "WordPress block to one workspace: import, opt-out, draft and export", () => presaleJourney(true), 240000);
test.runIf(process.env.RC_LOCAL_CAPTURE === "1" && !!process.env.RC_WORDPRESS_UI)(
  "WordPress native button: replay once, withdraw and revisit without restoring permission",
  () => presaleJourney(true, true), 420000);

test.runIf(process.env.RC_LOCAL_CAPTURE === "1")("applied map reach counts a filtered union across pages using broadcast consent", async () => {
  expect(process.env.GITHUB_ACTIONS).toBe("true");
  expect(process.env.SUPABASE_URL).toMatch(/^http:\/\/(127\.0\.0\.1|localhost):\d+$/);
  const { GET: contacts } = await import("../../../app/api/clients/[workspaceId]/subscribers/route");
  const db = getSupabaseClient();
  const org = randomUUID(), ws = randomUUID(), user = randomUUID();
  const owner = user+"@example.invalid";
  await db.from("organizations").insert({id:org,name:"Local map"}).throwOnError();
  await db.from("clients").insert({id:ws,org_id:org,name:"Tour",slug:ws,sandbox_mode:true}).throwOnError();
  await db.from("workspace_users").insert({id:user,workspace_id:ws,email:owner,password_hash:"disabled",
    role:"owner",is_active:true}).throwOnError();
  const common = {workspace_id:ws,consent_source:null,created_at:new Date(Date.now()-86400000).toISOString(),city:"Los Angeles",region:"CA",latitude:34.0522,longitude:-118.2437,
    confirmed:true,consent_email_marketing:true,suppressed:false,consented_at:new Date().toISOString()};
  await db.from("subscribers").insert([
    {...common,email:"fan1@example.invalid",consent_source:"widget:signup"}, {...common,email:"fan2@example.invalid",consent_source:"import:owner@example.invalid"},
    {...common,email:"fan3@example.invalid",suppressed:true,consent_email_marketing:false},
    {...common,email:"fan4@example.invalid",consent_email_marketing:false},
    {...common,email:"fan6@example.invalid",confirmed:false},
    {...common,email:"different@example.invalid"},
    {...common,email:"fan5@example.invalid",city:null,latitude:40.7,longitude:-74},
    {...common,email:"prior@example.invalid",latitude:null,longitude:null,
      created_at:new Date(Date.now()-20*86400000).toISOString()}
  ]).throwOnError();
  const token = createClientJWT(ws,user,owner,"owner");
  async function read(query:string) {
    const url = "http://localhost/api/clients/"+ws+"/subscribers?areas=34.0522,-118.2437,25;34.05,-118.25,10&limit=1&"+query;
    const result = await contacts(new NextRequest(url,{headers:{Authorization:"Bearer "+token}}),
      {params:Promise.resolve({workspaceId:ws})});
    expect(result.status).toBe(200);
    return result.json();
  }
  const { GET: overview } = await import("../../../app/api/clients/[workspaceId]/analytics/route");
  const report = await overview(new NextRequest("http://localhost/api/clients/"+ws+"/analytics",{
    headers:{ Authorization:"Bearer "+token }}), {params:Promise.resolve({workspaceId:ws})});
  expect(report.status).toBe(200);
  expect(await report.json()).toMatchObject({data:{new_subscribers:7,
    contact_sources:{forms:1,imports:1,unknown:5},
    recent_cities:{labeled:6,previous_labeled:1,top:[{label:"Los Angeles, CA",count:6,previous:1}]}}});
  const filtered = await read("search=fan&include_email_reach=1&offset=1");
  expect(filtered.subscribers).toHaveLength(1);
  expect(filtered).toMatchObject({total:5,email_eligible:2,
    email_exclusions:{suppressed:1,no_permission:1,unconfirmed:1,other:0}});
  expect(await read("search=fan")).not.toHaveProperty("email_exclusions");
  expect(await read("search=fan3&include_email_reach=1")).toMatchObject({total:1,email_eligible:0});
  expect(await read("search=absent&include_email_reach=1")).toMatchObject({total:0,email_eligible:0});
  expect(await read("search=fan")).not.toHaveProperty("email_eligible");

  const lists = await import("../../../app/api/clients/[workspaceId]/subscriber-lists/route");
  const members = await import("../../../app/api/clients/[workspaceId]/subscriber-lists/[id]/members/route");
  const campaigns = await import("../../../app/api/clients/[workspaceId]/campaigns/route");
  const { GET: estimate } = await import("../../../app/api/clients/[workspaceId]/campaigns/[id]/audience-estimate/route");
  const request = (path: string, body?: object) => new NextRequest("http://localhost/api/clients/" + ws + path, {
    method: body ? "POST" : "GET",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const params = { params: Promise.resolve({ workspaceId: ws }) };
  const byId = (id: string) => ({ params: Promise.resolve({ workspaceId: ws, id }) });
  const ids: string[] = [];
  for (let offset = 0; offset < filtered.total; offset++) {
    const page = await read("search=fan&offset=" + offset);
    ids.push(page.subscribers[0].id);
  }
  expect(new Set(ids).size).toBe(5);
  const saved = await lists.POST(request("/subscriber-lists", { name: "LA fans" }), params);
  expect(saved.status).toBe(201);
  const list = await saved.json();
  const added = await members.POST(request("/subscriber-lists/" + list.id + "/members",
    { subscriber_ids: ids }), byId(list.id));
  expect(added.status).toBe(200);
  expect(await added.json()).toMatchObject({ ok: true, added: 5 });
  const refreshed = await lists.GET(request("/subscriber-lists"), params);
  expect(await refreshed.json()).toMatchObject({ lists: [{ id: list.id, name: "LA fans" }] });

  const audience = "list:" + list.id;
  const created = await campaigns.POST(request("/campaigns", {
    title: "LA dates", subject: "LA dates", audience, editor_html: "<p>Los Angeles dates</p>",
  }), params);
  expect(created.status).toBe(201);
  const campaign = await created.json();
  expect(campaign).toMatchObject({ audience, status: "draft", sent_count: 0 });
  async function checkEstimate(count: number) {
    const reach = await members.GET(request("/subscriber-lists/" + list.id + "/members?summary=email"), byId(list.id));
    expect(reach.status).toBe(200);
    expect(reach.headers.get("cache-control")).toContain("no-store");
    expect(await reach.json()).toEqual({ workspace_id: ws, list_id: list.id, total: 5, email_eligible: count });
    const review = await estimate(request("/campaigns/" + campaign.id + "/audience-estimate"), byId(campaign.id));
    expect(review.status).toBe(200);
    expect(await review.json()).toMatchObject({ count, audience, filters: { list_id: list.id } });
  }
  await checkEstimate(filtered.email_eligible);

  // A second tab saves a different audience after the editor tested this list.
  // Use the actual review issuer without contacting an email provider.
  const { issueReviewReceipt } = await import("../broadcast-review");
  const { PATCH } = await import("../../../app/api/clients/[workspaceId]/campaigns/[id]/route");
  const { POST: send } = await import("../../../app/api/clients/[workspaceId]/campaigns/[id]/send/route");
  const path = "/campaigns/" + campaign.id;
  const patch = (body: object) => PATCH(new NextRequest("http://localhost/api/clients/" + ws + path, {
    method: "PATCH", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }), byId(campaign.id));
  const receipt = (revision: string) => issueReviewReceipt({
    workspaceId: ws, userId: user, campaignId: campaign.id, revision,
  });
  const currentDraft = async () => (await db.from("campaigns")
    .select("updated_at,status,audience,scheduled_for").eq("id", campaign.id).single().throwOnError()).data;
  const beforeEdit = await currentDraft();
  const stale = receipt(beforeEdit.updated_at);
  expect((await patch({ audience: "confirmed" })).status).toBe(200);
  const edited = await currentDraft();
  expect(edited.updated_at).not.toBe(beforeEdit.updated_at);
  const schedule = (review_receipt: string) => patch({ schedule_now: true, review_receipt,
    schedule_for: new Date(Date.now() + 86400000).toISOString() });
  const rejected = await send(request(path + "/send", { review_receipt: stale }), byId(campaign.id));
  expect(rejected.status).toBe(409);
  expect((await rejected.json()).error).toContain("out of date");
  const blocked = await schedule(stale);
  expect(blocked.status).toBe(409);
  expect((await blocked.json()).error).toContain("out of date");
  expect(await currentDraft()).toEqual(edited);

  // Restoring the same list still requires a new review.
  expect((await patch({ audience })).status).toBe(200);
  expect((await schedule(stale)).status).toBe(409);
  const restored = await currentDraft();
  expect((await schedule(receipt(restored.updated_at))).status).toBe(200);
  expect(await currentDraft()).toMatchObject({ audience, status: "scheduled" });
  expect((await patch({ unschedule: true })).status).toBe(200);
  expect(await currentDraft()).toMatchObject({ audience, status: "draft", scheduled_for: null });

  await db.from("subscribers").update({ consent_email_marketing: false })
    .eq("workspace_id", ws).eq("email", "fan1@example.invalid").throwOnError();
  expect(await read("search=fan&include_email_reach=1")).toMatchObject({ total: 5, email_eligible: 1 });
  await checkEstimate(1);
  const { count } = await db.from("campaign_jobs").select("id", { head: true, count: "exact" })
    .eq("campaign_id", campaign.id).throwOnError();
  expect(count).toBe(0);

  // Inspect the disposable queue only. Never drain it or contact a provider.
  const { enqueueCampaignJob, parseAudience } = await import("../send-queue");
  expect(() => parseAudience("list:")).toThrow();
  expect(parseAudience(audience, "sms")).toEqual({ audience: "all", listId: list.id });
  const job = await enqueueCampaignJob({
    workspaceId: ws, campaignId: campaign.id, audience: campaign.audience,
    geo: { country: null, regions: [], cities: [], center_lat: null, center_lng: null, radius_km: null },
  });
  expect(job.queued).toBe(1);
  const { data: eligible } = await db.from("subscribers").select("id,unsubscribe_token").eq("workspace_id", ws)
    .eq("email", "fan2@example.invalid").single().throwOnError();
  const { data: recipients } = await db.from("campaign_job_recipients").select("subscriber_id")
    .eq("job_id", job.jobId).throwOnError();
  expect(recipients).toEqual([{ subscriber_id: eligible.id }]);

  // The last eligible subscriber unsubscribes after queue creation but before
  // worker pickup. Repeated pickup must never return this address.
  const { POST: unsubscribe } = await import("../../../app/api/unsubscribe/route");
  const link = "http://localhost/api/unsubscribe?token=" + eligible.unsubscribe_token;
  const result = await unsubscribe(new NextRequest(link, {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: "List-Unsubscribe=One-Click",
  }));
  expect(result.status).toBe(200);
  const claim = async () => (await db.rpc("claim_campaign_recipients", {
    p_job_id: job.jobId, p_limit: 100, p_channel: "email",
  }).throwOnError()).data;
  expect(await claim()).toEqual([]);
  expect(await claim()).toEqual([]);
  const { data: retired } = await db.from("campaign_job_recipients")
    .select("subscriber_id,status,dispatch_started_at").eq("job_id", job.jobId).throwOnError();
  expect(retired).toEqual([{ subscriber_id: eligible.id, status: "failed", dispatch_started_at: null }]);
  expect(await read("search=fan&include_email_reach=1")).toMatchObject({ total: 5, email_eligible: 0,
    email_exclusions:{suppressed:2,no_permission:2,unconfirmed:1,other:0} });
  await checkEstimate(0);
},30000);

test.runIf(process.env.RC_LOCAL_CAPTURE === "1")("a new signup never inherits the removed contact's submissions at the same address", async () => {
  expect(process.env.GITHUB_ACTIONS).toBe("true");
  expect(process.env.SUPABASE_URL).toMatch(/^http:\/\/(127\.0\.0\.1|localhost):\d+$/);
  const { DELETE: remove } = await import("../../../app/api/clients/[workspaceId]/subscribers/[id]/route");
  const { GET: history } = await import("../../../app/api/clients/[workspaceId]/subscribers/[id]/submissions/route");
  const { GET: exportContact } = await import("../../../app/api/clients/[workspaceId]/gdpr/export/[subscriberId]/route");
  const { captureIntelligence } = await import("../capture-intelligence");
  const db = getSupabaseClient();
  const org = randomUUID(), workspaceId = randomUUID(), user = randomUUID(), widget = randomUUID();
  const owner = "forms-owner@example.invalid";
  await db.from("organizations").insert({ id: org, name: "Form history" }).throwOnError();
  await db.from("clients").insert({ id: workspaceId, org_id: org, name: "Tour", slug: workspaceId, sandbox_mode: true }).throwOnError();
  await db.from("workspace_users").insert({ id: user, workspace_id: workspaceId, email: owner,
    password_hash: "disabled", role: "owner", is_active: true }).throwOnError();
  await db.from("widgets").insert({ id: widget, workspace_id: workspaceId, name: "Tour", slug: widget,
    type: "newsletter", is_active: true, subscribe_to_list: true, collect_location: false }).throwOnError();
  const headers = { Authorization: "Bearer " + createClientJWT(workspaceId, user, owner, "owner") };
  const request = (path: string, method = "GET") => new NextRequest(
    "http://localhost/api/clients/" + workspaceId + path, { method, headers });

  async function submit(attempt: string) {
    const response = await POST(new NextRequest("http://localhost/api/public/forms/" + widget + "/submit", {
      method: "POST", headers: { "content-type": "application/json", "x-vercel-forwarded-for": "192.0.2.42" },
      body: JSON.stringify({ attempt_id: attempt, email: "fan@example.invalid", permission_version: "capture-analytics-v1",
        displayed_subscription: true, analytics_consent: false }),
    }), { params: Promise.resolve({ id: widget }) });
    expect(response.status).toBe(200);
    return response.json();
  }
  async function linked() {
    const { data } = await db.from("widget_submissions").select("id,subscriber_id")
      .eq("workspace_id", workspaceId).eq("widget_id", widget).not("subscriber_id", "is", null)
      .single().throwOnError();
    if (!data.subscriber_id) throw new Error("Expected one linked submission");
    return { submission: data.id, id: data.subscriber_id };
  }

  const originalAttempt = randomUUID();
  expect(await submit(originalAttempt)).toMatchObject({ ok: true });
  const original = await linked();
  const removal = await remove(request("/subscribers/" + original.id, "DELETE"),
    { params: Promise.resolve({ workspaceId, id: original.id }) });
  expect(removal.status).toBe(200);
  expect(await submit(randomUUID())).toMatchObject({ ok: true });
  const current = await linked();
  expect(current.id).not.toBe(original.id);
  await db.from("subscribers").update({ phone_number: "+12025550123" })
    .eq("workspace_id", workspaceId).eq("id", current.id).throwOnError();
  expect(await submit(originalAttempt)).toMatchObject({ ok: true, replayed: true });
  const { data: previous } = await db.from("widget_submissions").select("subscriber_id")
    .eq("workspace_id", workspaceId).eq("id", original.submission).single().throwOnError();
  expect(previous.subscriber_id).toBeNull();

  const list = await history(request("/subscribers/" + current.id + "/submissions"),
    { params: Promise.resolve({ workspaceId, id: current.id }) });
  expect(list.status).toBe(200);
  expect(await list.json()).toMatchObject({ submissions: [{ id: current.submission }], has_more: false });
  const file = await exportContact(request("/gdpr/export/" + current.id),
    { params: Promise.resolve({ workspaceId, subscriberId: current.id }) });
  expect(file.status).toBe(200);
  expect(await file.json()).toMatchObject({ subscriber: { id: current.id, phone_number: "+12025550123" },
    capture_form_submissions: [{ id: current.submission }], export_scope: { linked_records_only: true } });
  const report = await captureIntelligence(workspaceId, widget, "2000-01-01T00:00:00Z", "2100-01-01T00:00:00Z");
  expect(report).toMatchObject({ submission_rows: 2, unlinked_submission_rows: 1,
    distinct_linked_contacts: 1, current_email_eligible: 1 });
}, 30000);
