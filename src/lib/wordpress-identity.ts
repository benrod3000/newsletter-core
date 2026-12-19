// Server-only WordPress.com Connect adapter. No site access, writes or sessions.
// https://developer.wordpress.com/docs/api/wpcc/
import { randomBytes } from "node:crypto";

type Client = { clientId: string; secret: string; redirectUri: string };
type Identity = { provider: "wordpress.com"; subject: string; email: string };

export function wordpressIdentity(client: Client) {
  const {clientId, secret, redirectUri} = client;
  const callback = new URL(redirectUri);
  if (!/^\d+$/.test(clientId) || !secret.trim() || callback.protocol !== "https:" ||
      callback.username || callback.password || callback.hash || callback.search) {
    throw new Error("Invalid WordPress.com client configuration");
  }
  function begin() {
    const state = randomBytes(32).toString("hex");
    const url = new URL("https://public-api.wordpress.com/oauth2/authenticate");
    url.search = new URLSearchParams({
      response_type: "code", client_id: clientId, redirect_uri: redirectUri, scope: "auth", state,
    }).toString();
    return {state, url: url.href};
  }

  // The caller must atomically consume a short-lived state bound to this browser
  // and provider. Never use the returned email to auto-link a workspace.
  async function finish(params: URLSearchParams, consumeState: (state: string) => Promise<boolean>): Promise<Identity> {
    const state = params.get("state");
    const code = params.get("code");
    const failure = new Error("WordPress.com identity could not be verified");
    if (!state || !/^[a-f0-9]{64}$/.test(state) || params.getAll("state").length !== 1 ||
        !await consumeState(state) || params.has("error") || params.getAll("code").length !== 1 ||
        !code?.trim()) throw failure;
    try {
      const options = { redirect: "error", cache: "no-store", signal: AbortSignal.timeout(10000) } as const;
      const exchange = await fetch("https://public-api.wordpress.com/oauth2/token", {
        ...options, method: "POST",
        body: new URLSearchParams({grant_type:"authorization_code", client_id:clientId,
          client_secret:secret, redirect_uri:redirectUri, code}),
      });
      if (!exchange.ok) throw failure;
      const token = await exchange.json();
      if (typeof token?.access_token !== "string" || !/^\S+$/.test(token.access_token)) throw failure;
      const response = await fetch("https://public-api.wordpress.com/rest/v1.1/me", {
        ...options, headers: { Authorization: "Bearer " + token.access_token },
      });
      if (!response.ok) throw failure;
      const user = await response.json();
      if (user?.verified !== true || !Number.isSafeInteger(user.ID) || user.ID < 1 ||
          typeof user.email !== "string" || user.email.length > 254 ||
          !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(user.email)) throw failure;
      return {provider:"wordpress.com", subject:String(user.ID), email:user.email};
    } catch {
      throw failure;
    }
  }
  return {begin, finish};
}
