import { wordpressConfirmation } from "../../src/lib/wordpress-confirmation";
// Run with the isolated Vitest config in wordpress-lab.yml.
// Chromium owns all cookies. Every hostname is intercepted before network access.
import { test, expect, vi } from "vitest";
import { chromium } from "playwright";
import { wordpressFlow } from "../../src/lib/wordpress-flow";
import { confirmAndContinue, exchangeSignup } from "../../src/lib/wordpress-registration";

vi.mock("../../src/lib/jwt", () => ({createClientJWT:()=>"fixture-session"}));
vi.mock("../../src/lib/totp", () => ({}));
vi.mock("../../src/lib/email-sender", () => ({}));
vi.mock("../../src/lib/demo", () => ({ isDemoAccount: () => false }));
vi.mock("../../src/lib/client-ip", () => ({ getClientIp: () => "192.0.2.1" }));
vi.mock("../../src/lib/disposable-emails", () => ({ isDisposableEmail: () => false }));
vi.mock("../../src/lib/rate-limit", () => ({ rateLimit: async () => ({ allowed:true }) }));
vi.mock("../../src/lib/turnstile", () => ({ verifyTurnstileToken: async t => t === "fixture" }));

test("a browser can confirm once on the callback site and recover after cookie loss", async () => {
  const origin = "https://backend.test";
  const redirectUri = origin + "/api/auth/oauth/wordpress/callback";
  const pending = new Set();
  const handoffs = new Set();
  let created = 0;
  let exchanges = 0;
  const db = { async rpc(name, {op,payload}) {
    if (name !== "wordpress_identity_action") throw Error("Unexpected RPC");
    const key = payload.digest;
    if (op === "begin") return { data:pending.add(key).has(key) };
    if (op === "consume") return { data:pending.delete(key) };
    if (op === "lookup") return { data:false };
    if (op === "signup") {
      const accepted = pending.delete(key);
      if (accepted) {
        created++;
        handoffs.add(payload.handoff);
      }
      return { data:accepted };
    }
    if (op === "redeem_signup") return {data:handoffs.delete(key) && {
      id:"test-member",workspace_id:"test-workspace",email:"pilot@example.invalid",
      role:"owner",is_active:true,totp_enabled:false
    }};
    throw Error("Unexpected operation");
  }};
  const flow = wordpressFlow(db,{clientId:"123",secret:"fixture",redirectUri});
  const browser = await chromium.launch();
  try {
    vi.stubGlobal("fetch", async url => {
      if (url === "https://public-api.wordpress.com/oauth2/token") {
        exchanges++;
        return Response.json({access_token:"fixture",scope:"auth"});
      }
      if (url === "https://public-api.wordpress.com/rest/v1.1/me")
        return Response.json({ID:42,email:"pilot@example.invalid",verified:true,email_verified:true});
      throw Error("Unexpected network request");
    });
    const context = await browser.newContext({serviceWorkers:"block"});
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    let proof, callback, submitted;
    let attempts = 0;
    let seenCookie;
    await context.route("**/*", async route => {
      const request = route.request();
      const url = new URL(request.url());
      const headers = await request.allHeaders();
      const html = (body, extra = {}) => route.fulfill({contentType:"text/html",body,
        headers:{"cache-control":"no-store","referrer-policy":"no-referrer",...extra}});
      if (url.href === "https://challenges.cloudflare.com/turnstile/v0/api.js")
        return route.fulfill({contentType:"application/javascript",body:"window.verified('fixture')"});
      if (url.href === origin + "/api/auth/oauth/wordpress" || url.href === origin + "/start") {
        const attempt = await flow.begin();
        const state = new URL(attempt.url).searchParams.get("state");
        return html('<a href="https://provider.test/?state='+state+'">Connect</a>',
          {"set-cookie":attempt.cookie});
      }
      if (url.origin === "https://provider.test") {
        const state = url.searchParams.get("state");
        return html('<a href="'+redirectUri+'?code=fixture&amp;state='+state+'">Return</a>');
      }
      if (url.origin + url.pathname === redirectUri) {
        try {
          proof = await flow.finishCallback(new Request(url,{headers}));
        } catch {
          return html('<a href="/start">Restart</a>');
        }
        callback = url.href;
        const screen = wordpressConfirmation(proof,"test-key");
        return route.fulfill({headers:Object.fromEntries(screen.headers),body:await screen.text()});
      }
      if (url.href === "https://frontend.test/") return html("<p>Separate site</p>");
      if (url.href === origin + "/api/auth/oauth/wordpress/confirm") {
        seenCookie = (headers.cookie || "").includes("__Host-veloce-wp=");
        if (seenCookie) {
          submitted = request.postData();
          attempts++;
        }
        const result = await confirmAndContinue(new Request(url,{
          method:request.method(),headers,body:request.postData()
        }),origin,flow);
        return route.fulfill({status:result.status,headers:Object.fromEntries(result.headers),body:await result.text()});
      }
      if (url.href === origin + "/oauth/wordpress/continue") {
        // Stand-in for the frontend auth store. Only the browser supplies the cookies.
        return html(`<script>
          fetch("/api/auth/oauth/wordpress/exchange",{method:"POST",headers:{"Content-Type":"application/json"}})
            .then(r=>r.json()).then(data=>{
              if(data.step==="signed-in" && data.token==="fixture-session" && data.workspaceId==="test-workspace")
                location.replace("/dashboard");
            });
        </script>`);
      }
      if (url.href === origin + "/api/auth/oauth/wordpress/exchange") {
        const result = await exchangeSignup(new Request(url,{method:request.method(),headers}),origin,flow);
        return route.fulfill({status:result.status,json:await result.json()});
      }
      if (url.href === origin + "/dashboard") {
        return html("<h1>Dashboard</h1>");
      }
      return route.abort();
    });
    const click = label => page.getByText(label,{exact:true}).click();
    await page.setViewportSize({width:360,height:740});
    await page.goto(origin + "/start");
    await click("Connect");
    await context.clearCookies();
    await click("Return");
    await click("Restart");
    expect(exchanges).toBe(0);
    await click("Connect");
    await click("Return");
    const button = page.getByRole("button",{name:"Create workspace"});
    await button.waitFor();
    expect(page.url()).toBe(redirectUri);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(await page.getByText("pilot@example.invalid").count()).toBe(1);
    const field = page.getByLabel("Workspace name");
    await field.fill("   ");
    expect(await button.isDisabled()).toBe(true);
    await field.fill("  Pilot  ");
    await page.evaluate(() => window.expired());
    expect(await button.isDisabled()).toBe(true);
    await page.evaluate(() => window.verified("fixture"));
    expect(proof.step).toBe("confirm-signup");
    expect(exchanges).toBe(1);
    expect(created).toBe(0);
    expect(await page.evaluate(() => document.cookie)).toBe("");
    expect(page.url()).not.toContain(proof.ticket);
    const other = await context.newPage();
    await other.goto("https://frontend.test/");
    await other.evaluate(async endpoint => {
      await fetch(endpoint,{method:"POST",mode:"no-cors",credentials:"include",body:"probe"});
    },origin+"/api/auth/oauth/wordpress/confirm");
    expect(seenCookie).toBe(false);
    expect(created).toBe(0);
    await button.click();
    await page.getByRole("heading",{name:"Dashboard"}).waitFor();
    expect(page.url()).toBe(origin+"/dashboard");
    expect(exchanges).toBe(1);
    expect(handoffs.size).toBe(0);
    expect(seenCookie).toBe(true);
    expect(attempts).toBe(1);
    expect(JSON.parse(submitted)).toMatchObject({name:"Pilot",confirmed:true});
    const replay = await page.evaluate(async body => {
      const response = await fetch("/api/auth/oauth/wordpress/confirm",{
        method:"POST",headers:{"content-type":"application/json"},body});
      return (await response.json()).accepted;
    },submitted);
    expect(replay).toBe(false);
    await page.goto(callback);
    await page.getByText("Restart").waitFor();
    expect(exchanges).toBe(1);
    expect(created).toBe(1);
  } finally {
    vi.unstubAllGlobals();
    await browser.close();
  }
},30000);
