// Run with the isolated Vitest config in full-schema.yml.
// Only the loopback server is reachable. External services are simulated.
import { test, expect, vi } from "vitest";
import { generateSync } from "otplib";
import { generateTOTPSecret, verifyTOTP } from "../../src/lib/totp";
import { POST as verifySecondFactor } from "../../app/api/auth/totp/verify/route";
import { chromium } from "playwright";
import { GET as start } from "../../app/api/auth/oauth/wordpress/route";
import { GET as finish } from "../../app/api/auth/oauth/wordpress/callback/route";
import { POST as confirm } from "../../app/api/auth/oauth/wordpress/confirm/route";
import { POST as exchange } from "../../app/api/auth/oauth/wordpress/exchange/route";

import { createServer } from "node:https";
import { readFile } from "node:fs/promises";
import { NextRequest } from "next/server";
import { getSupabaseClient } from "../../src/lib/supabase";
import { GET as analytics } from "../../app/api/clients/[workspaceId]/analytics/route";
import { GET as activity } from "../../app/api/clients/[workspaceId]/activity/route";
import { verifyClientJWT } from "../../src/lib/jwt";

test("a browser can confirm once on the callback site and recover after cookie loss", async () => {
  const origin = "https://127.0.0.1:8443";
  const redirectUri = origin + "/api/auth/oauth/wordpress/callback";
  expect(process.env.GITHUB_ACTIONS).toBe("true");
  const base = process.env.SUPABASE_URL;
  expect(base).toMatch(/^http:\/\/(127\.0\.0\.1|localhost):\d+$/);
  const db = getSupabaseClient();
  vi.stubEnv("WORDPRESS_LOGIN_ENABLED", "true");
  vi.stubEnv("ATOMIC_PASSWORD_SIGNUP", "true");
  const apiOrigin = "https://api.example.invalid";
  vi.stubEnv("WORDPRESS_API_ORIGIN", apiOrigin);
  vi.stubEnv("WORDPRESS_ORIGIN", origin);
  vi.stubEnv("WORDPRESS_CLIENT_ID", "123");
  vi.stubEnv("WORDPRESS_CLIENT_SECRET", "fixture");
  vi.stubEnv("TURNSTILE_SITE_KEY", "test-key");
  const member = async () =>
    (
      await db
        .from("workspace_users")
        .select("id,workspace_id,email")
        .eq("email", "wp-browser@example.invalid")
        .throwOnError()
    ).data;
  const realFetch = globalThis.fetch;
  let exchanges = 0,
    attempts = 0,
    redemptions = 0;
  let lastExchange, proof, callback, submitted, seenCookie;
  const server = createServer(
    {
      key: await readFile(process.env.RUNNER_TEMP + "/key.pem"),
      cert: await readFile(process.env.RUNNER_TEMP + "/cert.pem"),
    },
    async (req, res) => {
      try {
        const url = new URL(req.url, origin);
        // Both sites must be local for Chromium's loopback access policy.
        if (
          req.headers.host === "localhost:8443" &&
          req.url === "/probe" &&
          req.method === "GET"
        )
          return res
            .writeHead(200, { "Content-Type": "text/html" })
            .end("<p>Separate site</p>");
        if (url.origin !== origin || req.headers.host !== url.host)
          return res.writeHead(400).end();
        const path = url.pathname;
        const send = async (response) => {
          const headers = Object.fromEntries(response.headers);
          const cookies = response.headers.getSetCookie();
          if (cookies.length) headers["set-cookie"] = cookies;
          res
            .writeHead(response.status, headers)
            .end(Buffer.from(await response.arrayBuffer()));
        };
        const html = (body, extra = {}) =>
          res
            .writeHead(200, {
              "Content-Type": "text/html",
              "Cache-Control": "no-store",
              "Referrer-Policy": "no-referrer",
              ...extra,
            })
            .end(body);
        const headers = { ...req.headers, "x-vercel-forwarded-for": "192.0.2.31" };
        // Model the frontend external rewrite. No network call to the API hostname.
        const upstream = apiOrigin + path + url.search;
        if (path === "/api/auth/oauth/wordpress") {
          const attempt = await start(new Request(upstream, { headers }));
          expect(new URL(attempt.headers.get("location")).searchParams.get("redirect_uri")).toBe(redirectUri);
          const state = new URL(attempt.headers.get("location")).searchParams.get("state");
          // A separate navigation lets Playwright intercept the simulated provider.
          return html(
            '<a href="https://provider.test/?state=' + state + '">Connect</a>',
            { "Set-Cookie": attempt.headers.get("set-cookie") },
          );
        }
        if (origin + path === redirectUri) {
          const result = await finish(new Request(upstream, { headers }));
          if (result.headers.get("location") === "/login?oauth_error=wordpress")
            return html('<a href="/signup">Restart</a>');
          if (result.status === 303) return await send(result);
          callback = url.href;
          proof = JSON.parse((await result.clone().text()).match(/const proof = (.*);/)[1]);
          return await send(result);
        }
        if (["/signup", "/login", "/oauth/wordpress/continue", "/dashboard"].includes(path))
          return html(await readFile("wp-preview-frontend/dist/index.html"));
        if (/^\/assets\/[A-Za-z0-9._-]+$/.test(path)) {
          const type = path.endsWith(".js")
            ? "application/javascript"
            : path.endsWith(".css")
              ? "text/css"
              : "application/octet-stream";
          const asset = await readFile("wp-preview-frontend/dist" + path);
          return res.writeHead(200, { "Content-Type": type }).end(asset);
        }
        if (req.method === "POST") {
          let body = "";
          for await (const chunk of req) body += chunk;
          const request = new Request(upstream, { method: "POST", headers, body });
          if (path === "/api/auth/totp/verify") {
            return await send(await verifySecondFactor(new NextRequest(url.href, {
              method: "POST", headers, body,
            })));
          }
          if (path === "/api/auth/oauth/wordpress/confirm") {
            seenCookie = (headers.cookie || "").includes("__Host-veloce-wp=");
            if (seenCookie) {
              submitted = body;
              attempts++;
            }
            return await send(await confirm(request));
          }
          if (path === "/api/auth/oauth/wordpress/exchange") {
            const result = await exchange(request);
            if (result.ok) {
              redemptions++;
              lastExchange = request;
            }
            return await send(result);
          }
        }
        const match = path.match(
          /^\/api\/clients\/([a-f0-9-]+)\/(analytics|activity)$/,
        );
        if (req.method === "GET" && match) {
          const handler = match[2] === "analytics" ? analytics : activity;
          return await send(
            await handler(new NextRequest(url.href, { headers }), {
              params: Promise.resolve({ workspaceId: match[1] }),
            }),
          );
        }
        res.writeHead(404, { "Content-Type": "application/json" }).end("{}");
      } catch (error) {
        console.error("Local HTTPS request failed", error.name);
        res.writeHead(500).end();
      }
    },
  );
  const browser = await chromium.launch({
    executablePath: process.env.CHROME_BIN,
  });
  try {
    await new Promise((resolve, reject) =>
      server.once("error", reject).listen(8443, "127.0.0.1", resolve),
    );
    vi.stubEnv("TURNSTILE_SECRET_KEY", "local-only");
    const challenges = [];
    vi.stubGlobal("fetch", async (url, init) => {
      const target = url instanceof Request ? url.url : String(url);
      if (new URL(target).origin === base) return realFetch(url, init);
      if (target === "https://challenges.cloudflare.com/turnstile/v0/siteverify") {
        const params = new URLSearchParams(init?.body);
        if (init?.method !== "POST" || params.get("secret") !== "local-only")
          throw Error("Invalid local verification request");
        const token = params.get("response");
        challenges.push(token);
        return Response.json({ success: token === "fixture" });
      }
      if (target === "https://public-api.wordpress.com/oauth2/token") {
        exchanges++;
        return Response.json({
          access_token: "fixture",
          token_type: "bearer",
          scope: "auth",
        });
      }
      if (target === "https://public-api.wordpress.com/rest/v1.1/me")
        return Response.json({
          ID: 88592,
          email: "wp-browser@example.invalid",
          verified: true,
          email_verified: true,
          phone_account: false,
        });
      throw Error("Unexpected network request");
    });
    const context = await browser.newContext({
      serviceWorkers: "block",
      ignoreHTTPSErrors: true,
    });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    await context.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (url.origin === origin) return route.continue();
      if (url.href === "https://challenges.cloudflare.com/turnstile/v0/api.js")
        return route.fulfill({
          contentType: "application/javascript",
          body: "window.verified('fixture')",
        });
      if (url.origin === "https://provider.test")
        return route.fulfill({
          contentType: "text/html",
          body:
            '<a href="' +
            redirectUri +
            "?code=fixture&amp;state=" +
            url.searchParams.get("state") +
            '">Return</a><a href="' +
            redirectUri +
            "?error=access_denied&amp;state=" +
            url.searchParams.get("state") +
            '">Cancel</a>',
        });
      if (url.href === "https://localhost:8443/probe") return route.continue();
      return route.abort();
    });
    const click = (label) => page.getByText(label, { exact: true }).click();
    await page.setViewportSize({ width: 360, height: 740 });
    await page.goto(origin + "/signup");
    await click("Continue with WordPress.com");
    await click("Connect");
    await click("Cancel");
    await click("Restart");
    expect(exchanges).toBe(0);
    expect(await member()).toHaveLength(0);
    await click("Continue with WordPress.com");
    await click("Connect");
    await context.clearCookies();
    await click("Return");
    await click("Restart");
    expect(exchanges).toBe(0);
    await click("Continue with WordPress.com");
    await click("Connect");
    await click("Return");
    const button = page.getByRole("button", { name: "Create workspace" });
    await button.waitFor();
    expect(page.url()).toBe(redirectUri);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    expect(await page.getByText("wp-browser@example.invalid").count()).toBe(1);
    const field = page.getByLabel("Workspace name");
    await field.fill("   ");
    expect(await button.isDisabled()).toBe(true);
    await field.fill("  Pilot  ");
    await page.evaluate(() => window.expired());
    expect(await button.isDisabled()).toBe(true);
    await page.evaluate(() => window.verified("fixture"));
    expect(proof.ticket).toMatch(/^[a-f0-9]{64}$/);
    expect(exchanges).toBe(1);
    expect((await member()).length).toBe(0);
    expect(await page.evaluate(() => document.cookie)).toBe("");
    expect(page.url()).not.toContain(proof.ticket);
    const other = await context.newPage();
    try {
      await other.goto("https://localhost:8443/probe");
      await other.evaluate(async (endpoint) => {
        await fetch(endpoint, {
          method: "POST",
          mode: "no-cors",
          credentials: "include",
          body: "probe",
        });
      }, origin + "/api/auth/oauth/wordpress/confirm");
      expect.soft(seenCookie).toBe(false);
    } catch (error) {
      expect.soft(error.message, "Cross-site probe must complete").toBe("");
    }
    expect((await member()).length).toBe(0);
    // A rejected verification must leave this same signup available for retry.
    const rejected = await page.evaluate(async ({ email, subject, ticket }) => {
      const response = await fetch("/api/auth/oauth/wordpress/confirm", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email, subject, ticket, name: "Pilot", confirmed: true,
          turnstile_token: "expired",
        }),
      });
      return [response.status, await response.json()];
    }, proof);
    expect(rejected).toEqual([400, { accepted: false }]);
    expect(challenges).toEqual(["expired"]);
    expect(await member()).toHaveLength(0);
    expect(redemptions).toBe(0);
    expect((await context.cookies(origin)).some(
      (cookie) => cookie.name === "__Host-veloce-wp-exchange",
    )).toBe(false);
    const watchDashboard = () => Promise.all(
      ["analytics", "activity"].map((name) =>
        page.waitForResponse(
          (response) => new URL(response.url()).pathname.endsWith("/" + name),
          { timeout: 15000 },
        ),
      ),
    );
    const data = watchDashboard();
    await button.click();
    await page.locator("#dashboard-main").waitFor({ timeout: 12000 });
    expect(page.url()).toBe(origin + "/dashboard");
    expect(exchanges).toBe(1);
    const owner = (await member())[0];
    const state = await page.evaluate(
      () => JSON.parse(localStorage.getItem("auth-storage")).state,
    );
    expect(verifyClientJWT(state.token)).toMatchObject({
      userId: owner.id,
      workspaceId: owner.workspace_id,
      email: owner.email,
      role: "owner",
      aud: "session",
    });
    expect(state.workspaceId).toBe(owner.workspace_id);
    const loginCount = async () => (await db.from("audit_logs")
      .select("user_id", { count: "exact", head: true })
      .eq("workspace_id", owner.workspace_id).eq("user_id", owner.id)
      .eq("action", "login").contains("details", { provider: "wordpress.com" })
      .throwOnError()).count;
    expect(await loginCount()).toBe(1);
    expect(redemptions).toBe(1);
    expect(
      (await context.cookies(origin)).filter((c) =>
        c.name.startsWith("__Host-veloce-wp"),
      ),
    ).toHaveLength(0);
    const [overview, activityResponse] = await data;
    expect(overview.status()).toBe(200);
    expect(activityResponse.status()).toBe(200);
    expect((await overview.json()).data.total_subscribers).toBe(0);
    expect(seenCookie).toBe(true);
    expect(attempts).toBe(2);
    expect(challenges).toEqual(["expired", "fixture"]);
    expect(JSON.parse(submitted)).toMatchObject({
      name: "Pilot",
      confirmed: true,
    });
    const replay = await page.evaluate(async (body) => {
      const response = await fetch("/api/auth/oauth/wordpress/confirm", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });
      return (await response.json()).accepted;
    }, submitted);
    expect(replay).toBe(false);
    await page.goto(callback);
    await page.getByText("Restart").waitFor();
    expect(exchanges).toBe(1);
    expect(await member()).toEqual([owner]);
    await page.evaluate(() => localStorage.clear());
    await page.goto(origin + "/login");
    await click("Continue with WordPress.com");
    await click("Connect");
    const returning = watchDashboard();
    await click("Return");
    await page.locator("#dashboard-main").waitFor({ timeout: 12000 });
    expect(page.url()).toBe(origin + "/dashboard");
    const session = await page.evaluate(
      () => JSON.parse(localStorage.getItem("auth-storage")).state,
    );
    expect(session.workspaceId).toBe(owner.workspace_id);
    expect(verifyClientJWT(session.token)).toMatchObject({
      userId: owner.id,
      workspaceId: owner.workspace_id,
      email: owner.email,
      role: "owner",
      aud: "session",
    });
    for (const response of await returning) {
      expect(response.status()).toBe(200);
      expect(new URL(response.url()).pathname).toContain("/" + owner.workspace_id + "/");
    }
    // Reuse the exact original cookies, even though Chromium cleared them.
    expect((await exchange(lastExchange)).status).toBe(403);
    expect(await member()).toEqual([owner]);
    expect(exchanges).toBe(2);
    expect(attempts).toBe(2);
    expect(challenges).toEqual(["expired", "fixture"]);
    expect(await loginCount()).toBe(2);
    expect(redemptions).toBe(2);
    expect(
      (await context.cookies(origin)).filter((c) =>
        c.name.startsWith("__Host-veloce-wp"),
      ),
    ).toHaveLength(0);

    // A fresh browser login must stop at the real authenticator form.
    // The generated secret only belongs to the disposable database member.
    const secret = generateTOTPSecret();
    await db.from("workspace_users")
      .update({ totp_enabled: true, totp_secret: secret })
      .eq("id", owner.id).eq("workspace_id", owner.workspace_id).throwOnError();
    await page.evaluate(() => localStorage.clear());
    await page.goto(origin + "/login");
    await click("Continue with WordPress.com");
    await click("Connect");
    await click("Return");
    const codeInput = page.getByLabel("Authentication Code", { exact: true });
    await codeInput.waitFor();
    const signedIn = () => page.evaluate(() =>
      Boolean(JSON.parse(localStorage.getItem("auth-storage") || "{}").state?.token),
    );
    expect(await signedIn()).toBe(false);
    expect(await loginCount()).toBe(2);
    expect((await exchange(lastExchange)).status).toBe(403);
    const submitCode = async (value) => {
      await codeInput.fill(value);
      const response = page.waitForResponse(
        (r) => new URL(r.url()).pathname === "/api/auth/totp/verify",
      );
      await click("Verify Code");
      return await response;
    };
    const invalid = ["000000", "111111", "222222", "333333"].find(
      (value) => !verifyTOTP(value, secret),
    );
    const denied = await submitCode(invalid);
    expect(denied.status()).toBe(401);
    expect(await denied.json()).not.toHaveProperty("token");
    await page.getByText("Invalid code. Try again.", { exact: true }).waitFor();
    expect(await signedIn()).toBe(false);
    expect(await page.locator("#dashboard-main").count()).toBe(0);
    const verified = watchDashboard();
    expect((await submitCode(generateSync({ secret }))).status()).toBe(200);
    await page.locator("#dashboard-main").waitFor({ timeout: 12000 });
    for (const response of await verified) expect(response.status()).toBe(200);
    const finalState = await page.evaluate(() =>
      JSON.parse(localStorage.getItem("auth-storage")).state,
    );
    expect(verifyClientJWT(finalState.token)).toMatchObject({
      userId: owner.id, workspaceId: owner.workspace_id, role: "owner", aud: "session",
    });
    expect(await member()).toEqual([owner]);
    expect(redemptions).toBe(3);
    expect(await loginCount()).toBe(2);
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    server.closeAllConnections();
    server.close();
    await browser.close();
  }
}, 60000);
