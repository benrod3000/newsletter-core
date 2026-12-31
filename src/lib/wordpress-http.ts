import { audit, extractRequestMeta } from "./audit-log";
import { getClientIp } from "./client-ip";
import { rateLimit } from "./rate-limit";
import { recordLogin } from "./record-login";
import { getSupabaseClient } from "./supabase";
import { wordpressConfirmation } from "./wordpress-confirmation";
import { wordpressFlow } from "./wordpress-flow";
import {
  confirmAndContinue,
  exchangeSignup,
  finishWordPressPreview,
} from "./wordpress-registration";

type Stage = "start" | "callback" | "confirm" | "exchange";
const headers = {
  "Cache-Control": "private, no-store",
  "Referrer-Policy": "no-referrer",
};

export function wordpressHandler(stage: Stage) {
  return async function handle(req: Request): Promise<Response> {
    const env = process.env;
    const origin = env.WORDPRESS_ORIGIN;
    const clientId = env.WORDPRESS_CLIENT_ID;
    const secret = env.WORDPRESS_CLIENT_SECRET;
    const siteKey = env.TURNSTILE_SITE_KEY;
    if (
      env.WORDPRESS_LOGIN_ENABLED !== "true" || env.ATOMIC_PASSWORD_SIGNUP !== "true" ||
      !origin?.startsWith("https://") || new URL(req.url).origin !== origin ||
      !clientId || !/^\d+$/.test(clientId) || !secret?.trim() ||
      !siteKey || !/^[a-zA-Z0-9_-]{1,128}$/.test(siteKey) ||
      !env.TURNSTILE_SECRET_KEY?.trim() || !env.JWT_SECRET?.trim() ||
      !env.SUPABASE_URL?.trim() || !env.SUPABASE_SERVICE_ROLE_KEY?.trim()
    ) return new Response(null, { status: 404, headers });

    try {
      const flow = wordpressFlow(
        async (op, payload) => {
          const result = await getSupabaseClient()
            .rpc("wordpress_identity_action", { op, payload })
            .throwOnError();
          return result.data;
        },
        { clientId, secret, redirectUri: origin + "/api/auth/oauth/wordpress/callback" },
      );
      if (stage === "start") {
        const limit = await rateLimit("wp-start:" + getClientIp(req), 10, 10 / 60, "closed");
        if (!limit.allowed) return new Response(null, { status: 429, headers });
        const attempt = await flow.begin();
        return new Response(null, {
          status: 303,
          headers: { ...headers, Location: attempt.url, "Set-Cookie": attempt.cookie },
        });
      }
      if (stage === "callback") {
        const result = await finishWordPressPreview(req, origin, flow);
        return result instanceof Response ? result : wordpressConfirmation(result, siteKey);
      }
      if (stage === "confirm") return await confirmAndContinue(req, origin, flow);
      return await exchangeSignup(req, origin, flow, async (session) => {
        await Promise.allSettled([
          recordLogin(session.userId, extractRequestMeta(req)),
          audit(req, session, "login", { provider: "wordpress.com" }),
        ]);
      });
    } catch {
      if (stage === "callback")
        return new Response(null, { status: 303, headers: { ...headers, Location: "/login?oauth_error=wordpress" } });
      return new Response(null, { status: 503, headers });
    }
  };
}
