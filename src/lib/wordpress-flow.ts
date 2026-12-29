import { createHash, randomBytes } from "node:crypto";
import { wordpressIdentity, wordpressNextStep } from "./wordpress-identity";
import type { Json } from "./database.types";
import { createClientJWT } from "./jwt";
import { isDemoAccount } from "./demo";

type Client = Parameters<typeof wordpressIdentity>[0];
type LoginMode = "decision" | "login" | ((browser: string) => string);
type Action = "begin" | "consume" | "lookup" | "signup" | "prepare_login" | "redeem_signup";
type Store = (op: Action, payload: Record<string, string>) => Promise<Json>;

// Internal only. The store is supplied by the disposable database test.
// No public callback, production database binding or account-linking operation.
export function wordpressFlow(run: Store, client: Client) {
  const provider = wordpressIdentity(client);
  function digest(state: string, browser: string) {
    return createHash("sha256")
      .update(
        JSON.stringify([
          "wordpress.com",
          client.clientId,
          client.redirectUri,
          state,
          browser,
          "login",
        ]),
      )
      .digest("hex");
  }
  function signupDigest(
    browser: string,
    subject: string,
    email: string,
    ticket: string,
  ) {
    return createHash("sha256")
      .update(
        JSON.stringify([
          "wordpress-signup-v1",
          client.clientId,
          client.redirectUri,
          browser,
          subject,
          email,
          ticket,
        ]),
      )
      .digest("hex");
  }
  const cookie = "__Host-veloce-wp";
  const flags = "; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=";
  async function begin() {
    const { state, url } = provider.begin();
    const browser = randomBytes(32).toString("hex");
    if ((await run("begin", { digest: digest(state, browser) })) !== true)
      throw new Error("Cannot begin sign-in");
    return { url, cookie: cookie + "=" + browser + flags + "600" };
  }
  async function finish(
    params: URLSearchParams,
    browser: string,
    mode: LoginMode,
  ) {
    if (!/^[a-f0-9]{64}$/.test(browser))
      throw new Error("Invalid sign-in attempt");
    const identity = await provider.finish(
      params,
      async (state) =>
        (await run("consume", { digest: digest(state, browser) })) === true,
    );
    const { subject, email } = identity;
    const row = await run("lookup", { subject, email });
    if (row === true) return { step: "sign-in-to-link" as const };
    if (row === false) {
      if (isDemoAccount(email)) return { step: "unavailable" as const };
      const ticket = randomBytes(32).toString("hex");
      if (
        (await run("begin", {
          digest: signupDigest(browser, subject, email, ticket),
        })) !== true
      )
        throw new Error("Cannot prepare signup");
      return { step: "confirm-signup" as const, subject, email, ticket };
    }
    if (
      !row ||
      typeof row !== "object" ||
      Array.isArray(row) ||
      typeof row.id !== "string" ||
      typeof row.email !== "string" ||
      typeof row.workspace_id !== "string" ||
      typeof row.role !== "string" ||
      typeof row.is_active !== "boolean" ||
      typeof row.totp_enabled !== "boolean"
    )
      return { step: "unavailable" as const };
    const membership = {
      email: row.email,
      id: row.id,
      workspace_id: row.workspace_id,
      role: row.role,
      is_active: row.is_active,
      totp_enabled: row.totp_enabled,
    };
    const decision = await wordpressNextStep(identity, {
      bySubject: async () => [membership],
      emailInUse: async () => true,
    });
    // Sign only the already linked membership from this callback's database snapshot.
    // Never provision by email or mint login credentials on the linking path.
    if (decision.step !== "require-totp" && decision.step !== "continue-login")
      return { step: "unavailable" as const };
    if (mode === "decision") return decision;
    if (typeof mode === "function") {
      const handoff = mode(browser);
      if (!/^[a-f0-9]{64}$/.test(handoff) || isDemoAccount(email))
        return { step: "unavailable" as const };
      const accepted = await run("prepare_login", {
        subject, email, handoff, member: row.id, tenant: row.workspace_id,
      });
      return accepted === true
        ? { step: "exchange" as const }
        : { step: "unavailable" as const };
    }
    if (mode !== "login") return { step: "unavailable" as const };
    return issueCredentials(membership, email);
  }
  function issueCredentials(
    membership: {
      id: string;
      workspace_id: string;
      role: string;
      totp_enabled: boolean;
    },
    email: string,
  ) {
    const role = membership.role;
    if (
      isDemoAccount(email) ||
      (role !== "owner" && role !== "editor" && role !== "viewer")
    )
      return { step: "unavailable" as const };
    const address = email.trim().toLowerCase();
    if (membership.totp_enabled) {
      return {
        step: "totp-pending" as const,
        partialToken: createClientJWT(
          membership.workspace_id,
          membership.id,
          address,
          role,
          300,
          "totp_pending",
        ),
      };
    }
    return {
      step: "signed-in" as const,
      workspaceId: membership.workspace_id,
      email: address,
      role,
      token: createClientJWT(
        membership.workspace_id,
        membership.id,
        address,
        role,
      ),
    };
  }
  return {
    clearCookie: cookie + "=" + flags + "0",
    begin: () => begin(),
    // Server only. Never log the result or include it in a redirect.
    // Rehearsals default to decisions without issuing credentials.
    async finishCallback(
      request: Request,
      mode: LoginMode = "decision",
    ) {
      const url = new URL(request.url);
      const cookies = (request.headers.get("cookie") ?? "")
        .split(";")
        .map((part) => part.trim())
        .filter((part) => part.startsWith(cookie + "="));
      const browser = cookies[0]?.slice(cookie.length + 1);
      if (
        request.method !== "GET" ||
        url.origin + url.pathname !== client.redirectUri ||
        url.username ||
        url.password ||
        url.hash ||
        cookies.length !== 1 ||
        !browser ||
        !/^[a-f0-9]{64}$/.test(browser)
      ) {
        throw new Error("Invalid sign-in attempt");
      }
      return finish(url.searchParams, browser, mode);
    },

    // Internal only. A future HTTP handler must require same-origin POST,
    // Turnstile and signup rate limits. Never put the ticket in a URL.
    async confirmSignup(
      browser: string,
      input: {
        subject: string;
        email: string;
        ticket: string;
        name: string;
        confirmed: boolean;
      },
      handoff: string,
    ) {
      const { subject, email, ticket, name, confirmed } = input;
      if (
        !/^[a-f0-9]{64}$/.test(handoff) ||
        confirmed !== true ||
        typeof browser !== "string" ||
        !/^[a-f0-9]{64}$/.test(browser) ||
        typeof ticket !== "string" ||
        !/^[a-f0-9]{64}$/.test(ticket) ||
        typeof subject !== "string" ||
        !/^[1-9][0-9]{0,15}$/.test(subject) ||
        typeof email !== "string" ||
        email.length > 254 ||
        isDemoAccount(email) ||
        typeof name !== "string" ||
        !name.trim() ||
        name.trim().length > 80
      )
        return false;
      return (
        (await run("signup", {
          digest: signupDigest(browser, subject, email, ticket),
          subject,
          email,
          name: name.trim(),
          handoff,
        })) === true
      );
    },
    async redeemSignup(digest: string) {
      const row = await run("redeem_signup", { digest });
      if (
        !row ||
        typeof row !== "object" ||
        Array.isArray(row) ||
        row.is_active !== true ||
        typeof row.id !== "string" ||
        !row.id ||
        typeof row.workspace_id !== "string" ||
        !row.workspace_id ||
        typeof row.email !== "string" ||
        !row.email.trim() ||
        typeof row.role !== "string" ||
        typeof row.totp_enabled !== "boolean"
      )
        return { step: "unavailable" as const };
      return issueCredentials(
        {
          id: row.id,
          workspace_id: row.workspace_id,
          role: row.role,
          totp_enabled: row.totp_enabled,
        },
        row.email,
      );
    },
  };
}
