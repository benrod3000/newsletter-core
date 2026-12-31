import { POST as passwordSignup } from "../../../app/api/auth/signup/route";
import { sendTransactionalEmail } from "../email-sender";
import { createClient } from "@supabase/supabase-js";
import type { Database, Json } from "../database.types";
import { NextRequest } from "next/server";
import { generateSync } from "otplib";
import { generateTOTPSecret } from "../totp";
import { POST as verifySecondFactor } from "../../../app/api/auth/totp/verify/route";
import { randomUUID } from "node:crypto";
import { expect, test, vi } from "vitest";
import { verifyClientJWT, verifyPendingTOTPJWT } from "../jwt";
import { getSupabaseClient } from "../supabase";
import { wordpressFlow } from "../wordpress-flow";
import { confirmAndContinue, exchangeSignup, finishWordPressPreview } from "../wordpress-registration";

vi.mock("../email-sender", () => ({ sendTransactionalEmail: vi.fn(async () => undefined) }));
vi.mock("../audit-log", () => ({
  logAudit: vi.fn(),
  extractRequestMeta: () => ({ ip: "192.0.2.1", ua: "test" }),
  AUDIT_ACTIONS: {
    LOGIN_FAILED: "login_failed",
    TOTP_VERIFIED: "totp_verified",
  },
}));
vi.mock("../record-login", () => ({ recordLogin: vi.fn() }));
vi.mock("../rate-limit", () => ({
  rateLimit: async () => ({ allowed: true }),
}));
vi.mock("../turnstile", () => ({
  verifyTurnstileToken: async (t: string) => t === "synthetic",
}));
vi.mock("../client-ip", () => ({ getClientIp: () => "192.0.2.1" }));

test.runIf(process.env.RC_WORDPRESS_IDENTITY === "1")(
  "WordPress Connect registration and returning identity use the migrated database",
  async () => {
    expect(process.env.GITHUB_ACTIONS).toBe("true");
    const base = process.env.SUPABASE_URL!;
    expect(base).toMatch(/^http:\/\/(127\.0\.0\.1|localhost):\d+$/);
    const db = getSupabaseClient();
    const origin = "https://example.invalid";
    type Fixture = Database & {
      public: {
        Functions: {
          wordpress_identity_action: {
            Args: { op: string; payload: Json };
            Returns: Json;
          };
        };
      };
    };
    const lab = createClient<Fixture>(
      base,
      process.env.SUPABASE_SERVICE_ROLE_KEY!,
      { auth: { persistSession: false } },
    );
    const flow = wordpressFlow(
      async (op, payload) => {
        const result = await lab
          .rpc("wordpress_identity_action", { op, payload })
          .throwOnError();
        return result.data;
      },
      {
        clientId: "123",
        secret: "fixture",
        redirectUri: origin + "/api/auth/oauth/wordpress/callback",
      },
    );
    const name = "Pilot " + randomUUID();
    const email = randomUUID() + "@example.invalid";
    const profile = {
      ID: 472601,
      email,
      verified: true,
      email_verified: true,
      phone_account: false,
    };
    const original = globalThis.fetch;
    let exchanges = 0;
    vi.stubGlobal(
      "fetch",
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        if (new URL(url).origin === base) return original(input, init);
        if (url === "https://public-api.wordpress.com/oauth2/token") {
          exchanges++;
          return Response.json({
            access_token: "fixture",
            token_type: "bearer",
            scope: "auth",
          });
        }
        if (url === "https://public-api.wordpress.com/rest/v1.1/me")
          return Response.json(profile);
        throw new Error("Unexpected external request");
      },
    );
    async function begin() {
      const { url, cookie } = await flow.begin();
      const state = new URL(url).searchParams.get("state")!;
      const browser = cookie.split(";")[0].split("=")[1];
      const query = new URLSearchParams({ state, code: randomUUID() });
      const redirect = new URL(url).searchParams.get("redirect_uri");
      expect(redirect).toBe(origin + "/api/auth/oauth/wordpress/callback");
      const pair = cookie.split(";")[0];
      const finish = (header = pair, target = redirect, method = "GET") =>
        flow.finishCallback(
          new Request(target + "?" + query, {
            method,
            headers: { cookie: header },
          }),
        );
      const login = () =>
        flow.finishCallback(
          new Request(redirect + "?" + query, {
            headers: { cookie: pair },
          }),
          "login",
        );
      return { browser, query, finish, pair, login };
    }
    try {
      const denied = await begin();
      denied.query.delete("code");
      denied.query.set("error", "access_denied");
      await expect(denied.finish()).rejects.toThrow();
      denied.query.delete("error");
      denied.query.set("code", "unused");
      await expect(denied.finish()).rejects.toThrow();
      expect(exchanges).toBe(0);

      const first = await begin();
      await expect(first.finish("")).rejects.toThrow();
      await expect(
        first.finish(first.pair + "; " + first.pair),
      ).rejects.toThrow();
      await expect(
        first.finish("__Host-veloce-wp=" + "0".repeat(64)),
      ).rejects.toThrow();
      await expect(
        first.finish(first.pair, origin + "/api/auth/wordpress/link"),
      ).rejects.toThrow();
      await expect(
        first.finish(
          first.pair,
          "https://other.invalid/api/auth/oauth/wordpress/callback",
        ),
      ).rejects.toThrow();
      await expect(
        first.finish(first.pair, undefined, "POST"),
      ).rejects.toThrow();
      expect(exchanges).toBe(0);
      const callbacks = await Promise.allSettled([
        first.login(),
        first.login(),
      ]);
      expect(
        callbacks.filter((entry) => entry.status === "fulfilled"),
      ).toHaveLength(1);
      const proof = callbacks.find(
        (entry) => entry.status === "fulfilled",
      )!.value;
      await expect(first.finish()).rejects.toThrow();
      expect(exchanges).toBe(1);
      if (proof.step !== "confirm-signup")
        throw new Error("Expected explicit confirmation");
      const members = () =>
        db
          .from("workspace_users")
          .select("id,workspace_id,role")
          .eq("email", email)
          .throwOnError();
      expect((await members()).data).toEqual([]);
      const confirm = (browser: string) =>
        confirmAndContinue(
          new Request(origin + "/confirm", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              origin,
              cookie: "__Host-veloce-wp=" + browser,
            },
            body: JSON.stringify({
              ...proof,
              name,
              confirmed: true,
              turnstile_token: "synthetic",
            }),
          }),
          origin,
          flow,
        );
      expect((await confirm("0".repeat(64))).ok).toBe(false);
      expect((await members()).data).toEqual([]);
      const results = await Promise.all([
        confirm(first.browser),
        confirm(first.browser),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
      expect((await confirm(first.browser)).ok).toBe(false);
      const approval = results.find((r) => r.ok)!;
      expect(await approval.json()).toEqual({ accepted: true });
      const cookie = approval.headers.get("set-cookie")!;
      expect(cookie).toContain("HttpOnly; Secure; SameSite=Strict; Max-Age=60");
      const pair = cookie.split(";")[0];
      const exchange = (browser = first.browser, source = origin) =>
        exchangeSignup(
          new Request(origin + "/exchange", {
            method: "POST",
            headers: {
              origin: source,
              "content-type": "application/json",
              cookie: "__Host-veloce-wp=" + browser + "; " + pair,
            },
          }),
          origin,
          flow,
        );
      expect((await exchange("0".repeat(64))).status).toBe(403);
      expect(
        (await exchange(first.browser, "https://other.invalid")).status,
      ).toBe(403);
      const redeemed = await Promise.all([exchange(), exchange()]);
      expect(redeemed.map((r) => r.status).sort()).toEqual([200, 403]);
      const acceptedSession = redeemed.find((r) => r.ok)!;
      expect(acceptedSession.headers.get("cache-control")).toContain(
        "no-store",
      );
      const session = await acceptedSession.json();
      expect(session.step).toBe("signed-in");
      expect((await exchange()).status).toBe(403);

      const { data: org } = await db
        .from("organizations")
        .select("id")
        .eq("name", name)
        .single()
        .throwOnError();
      const { data: workspace } = await db
        .from("clients")
        .select("id")
        .eq("org_id", org.id)
        .single()
        .throwOnError();
      const { data: owners } = await members();
      expect(owners).toEqual([
        { id: expect.any(String), workspace_id: workspace.id, role: "owner" },
      ]);
      const linked = { membershipId: owners[0].id, workspaceId: workspace.id };
      expect(await (await begin()).finish()).toEqual({
        ...linked,
        step: "continue-login",
      });

      const returning = await begin();
      const signed = await returning.login();
      if (signed.step !== "signed-in")
        throw new Error("Expected linked member");
      const claims = {
        userId: linked.membershipId,
        workspaceId: linked.workspaceId,
        email,
        role: "owner",
      };
      expect(verifyClientJWT(session.token)).toMatchObject({
        ...claims,
        aud: "session",
      });
      expect(verifyClientJWT(signed.token)).toMatchObject({
        ...claims,
        aud: "session",
      });
      expect(verifyPendingTOTPJWT(signed.token)).toBeNull();
      await expect(returning.login()).rejects.toThrow();

      profile.ID++;
      expect(await (await begin()).login()).toEqual({
        step: "sign-in-to-link",
      });
      profile.ID--;
      profile.email = "changed@example.invalid";
      expect(await (await begin()).login()).toEqual({ step: "unavailable" });
      profile.email = email;
      // The callback sees an owner without MFA. Redemption must pick up
      // both a role downgrade and newly enabled MFA before issuing anything.
      const attempt = await begin();
      const handoff = await finishWordPressPreview(
        new Request(origin + "/api/auth/oauth/wordpress/callback?" + attempt.query, {
          headers: { cookie: attempt.pair },
        }),
        origin,
        flow,
      );
      if (!(handoff instanceof Response) || handoff.status !== 303)
        throw new Error("Expected returning handoff");
      const exchangeCookie = handoff.headers.get("set-cookie")!.split(";")[0];
      const secret = generateTOTPSecret();
      await db
        .from("workspace_users")
        .update({ role: "viewer", totp_enabled: true, totp_secret: secret })
        .eq("id", linked.membershipId)
        .throwOnError();
      expect(await (await begin()).finish()).toEqual({
        ...linked,
        step: "require-totp",
      });
      const completed = vi.fn();
      const redeem = () => exchangeSignup(
        new Request(origin + "/api/auth/oauth/wordpress/exchange", {
          method: "POST",
          headers: {
            origin,
            "content-type": "application/json",
            cookie: attempt.pair + "; " + exchangeCookie,
          },
        }),
        origin,
        flow,
        completed,
      );
      const challenge = await (await redeem()).json();
      expect((await redeem()).status).toBe(403);
      expect(completed).not.toHaveBeenCalled();
      if (challenge.step !== "totp-pending")
        throw new Error("Expected MFA challenge");
      expect(challenge).not.toHaveProperty("token");
      expect(verifyClientJWT(challenge.partialToken)).toBeNull();
      const pending = verifyPendingTOTPJWT(challenge.partialToken);
      expect(pending).toMatchObject({ ...claims, role: "viewer", aud: "totp_pending" });
      expect(pending!.exp - pending!.iat).toBe(300);
      const verify = (code: string) =>
        verifySecondFactor(
          new NextRequest(origin + "/api/auth/totp/verify", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              partial_token: challenge.partialToken,
              code,
            }),
          }),
        );
      const current = generateSync({ secret });
      const wrong = (current[0] === "0" ? "1" : "0") + current.slice(1);
      const rejected = await verify(wrong);
      expect(rejected.status).toBe(401);
      expect(await rejected.json()).not.toHaveProperty("token");
      const accepted = await verify(generateSync({ secret }));
      expect(accepted.status).toBe(200);
      const verified = await accepted.json();
      expect(verifyClientJWT(verified.token)).toMatchObject({
        ...claims,
        role: "viewer",
        aud: "session",
      });
      await db
        .from("workspace_users")
        .update({ is_active: false })
        .eq("id", linked.membershipId)
        .throwOnError();
      expect(await (await begin()).login()).toEqual({ step: "unavailable" });
      // Race the actual password route with a verified, pending WordPress
      // signup. Use both fixed orderings as well as concurrent requests.
      vi.stubEnv("ATOMIC_PASSWORD_SIGNUP", "true");
      for (const order of ["password", "wordpress", "concurrent"] as const) {
        vi.mocked(sendTransactionalEmail).mockClear();
        const address = randomUUID() + "@example.invalid";
        profile.ID++;
        profile.email = address;
        const pendingSignup = await begin();
        const verifiedProfile = await pendingSignup.finish();
        if (verifiedProfile.step !== "confirm-signup") throw new Error("Missing proof");
        const labels = ["Password " + randomUUID(), "WordPress " + randomUUID()];
        const password = () => passwordSignup(new NextRequest(origin + "/api/auth/signup", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            email: address.toUpperCase(), password: randomUUID(),
            workspace_name: labels[0], turnstile_token: "synthetic",
          }),
        }));
        const wordpress = () => confirmAndContinue(new Request(origin + "/confirm", {
          method: "POST",
          headers: { origin, cookie: pendingSignup.pair, "content-type": "application/json" },
          body: JSON.stringify({
            ...verifiedProfile, name: labels[1], confirmed: true, turnstile_token: "synthetic",
          }),
        }), origin, flow);
        let pw: Response, wp: Response;
        if (order === "password") {
          pw = await password();
          wp = await wordpress();
        } else if (order === "wordpress") {
          wp = await wordpress();
          pw = await password();
        } else {
          [pw, wp] = await Promise.all([password(), wordpress()]);
        }
        expect([[201, 400], [409, 200]]).toContainEqual([pw.status, wp.status]);
        if (order !== "concurrent") expect(pw.ok).toBe(order === "password");
        expect(sendTransactionalEmail).toHaveBeenCalledTimes(pw.ok ? 1 : 0);
        expect(wp.headers.has("set-cookie")).toBe(wp.ok);
        const winner = labels[pw.ok ? 0 : 1];
        const { data: organization } = await db.from("organizations").select("id,name")
          .in("name", labels).single().throwOnError();
        expect(organization.name).toBe(winner);
        const { data: client } = await db.from("clients").select("id,name,org_id")
          .in("name", labels).single().throwOnError();
        expect(client).toMatchObject({ name: winner, org_id: organization.id });
        const { data: owner } = await db.from("workspace_users").select("id,workspace_id,role")
          .eq("email", address).single().throwOnError();
        expect(owner).toMatchObject({ workspace_id: client.id, role: "owner" });
        const body = await pw.json();
        if (pw.ok) {
          expect(verifyClientJWT(body.token)).toMatchObject({ workspaceId: client.id, userId: owner.id });
        } else expect(body).not.toHaveProperty("token");
        expect((await (await begin()).finish()).step).toBe(pw.ok ? "sign-in-to-link" : "continue-login");
      }
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  },
  30000,
);
