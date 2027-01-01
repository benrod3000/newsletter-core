import { verifyClientJWT } from "./jwt";
import { createHash, randomBytes } from "node:crypto";
import { getClientIp } from "./client-ip";
import { rateLimit } from "./rate-limit";
import { isDisposableEmail } from "./disposable-emails";
import { verifyTurnstileToken } from "./turnstile";
import type { wordpressFlow } from "./wordpress-flow";

type Flow = Pick<ReturnType<typeof wordpressFlow>, "confirmSignup">;
type Confirm = (
  browser: string,
  input: Parameters<Flow["confirmSignup"]>[1],
) => Promise<boolean>;

// Internal boundary only. Call with the configured callback origin, never a
// value derived from request headers. No public route or session issuance.
async function confirmWordPressRegistration(
  req: Request,
  origin: string,
  flow: { confirmSignup: Confirm },
) {
  try {
    if (
      !origin.startsWith("https://") ||
      new URL(origin).origin !== origin ||
      req.method !== "POST" ||
      req.headers.get("origin") !== origin ||
      req.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !==
        "application/json"
    )
      return false;
    const cookies = (req.headers.get("cookie") ?? "")
      .split(";")
      .map((c) => c.trim())
      .filter((c) => c.startsWith("__Host-veloce-wp="));
    if (cookies.length !== 1) return false;
    const browser = cookies[0].match(/^__Host-veloce-wp=([a-f0-9]{64})$/)?.[1];
    if (!browser) return false;
    const ip = getClientIp(req);
    if (!(await rateLimit("signup:" + ip, 3, 3 / 60, "closed")).allowed)
      return false;
    const {
      subject,
      email,
      ticket,
      name,
      confirmed,
      turnstile_token: token,
    } = await req.json();
    if (
      confirmed !== true ||
      typeof name !== "string" ||
      !name.trim() ||
      name.trim().length > 80 ||
      typeof subject !== "string" ||
      !/^[1-9][0-9]{0,15}$/.test(subject) ||
      typeof ticket !== "string" ||
      !/^[a-f0-9]{64}$/.test(ticket) ||
      typeof email !== "string" ||
      email.length > 254 ||
      isDisposableEmail(email.trim().toLowerCase()) ||
      typeof token !== "string" ||
      !token.trim() ||
      token.length > 2048 ||
      !(await verifyTurnstileToken(token))
    )
      return false;
    return await flow.confirmSignup(browser, {
      subject,
      email,
      ticket,
      name: name.trim(),
      confirmed: true,
    });
  } catch {
    return false;
  }
}

const exchangeCookie = "__Host-veloce-wp-exchange";
const flags = "; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=";
function handoffDigest(origin: string, browser: string, key: string) {
  return createHash("sha256")
    .update(JSON.stringify(["wp-exchange-v1", origin, browser, key]))
    .digest("hex");
}

// Same-origin endpoints. Never accept a redirect target from the request.
export async function confirmAndContinue(
  req: Request,
  origin: string,
  flow: Flow,
) {
  const key = randomBytes(32).toString("hex");
  const accepted =
    new URL(req.url).origin === origin &&
    (await confirmWordPressRegistration(req, origin, {
      confirmSignup: (browser, input) =>
        flow.confirmSignup(browser, input, handoffDigest(origin, browser, key)),
    }));
  const response = Response.json(
    { accepted },
    { status: accepted ? 200 : 400, headers: { "Cache-Control": "no-store" } },
  );
  if (accepted)
    response.headers.set(
      "Set-Cookie",
      exchangeCookie + "=" + key + flags + "60",
    );
  return response;
}

// A returning callback sets a one-use cookie and
// redirects to a fixed local path. Credentials are issued only on redemption.
export async function finishWordPressPreview(
  req: Request,
  origin: string,
  flow: Pick<ReturnType<typeof wordpressFlow>, "finishCallback">,
) {
  if (!origin.startsWith("https://") || new URL(req.url).origin !== origin)
    throw new Error("Invalid preview origin");
  const key = randomBytes(32).toString("hex");
  const result = await flow.finishCallback(req, (browser) =>
    handoffDigest(origin, browser, key),
  );
  if (result.step === "confirm-signup") return result;
  if (result.step !== "exchange") throw new Error("Cannot continue sign-in");
  return new Response(null, {
    status: 303,
    headers: {
      Location: "/oauth/wordpress/continue",
      "Cache-Control": "private, no-store",
      "Referrer-Policy": "no-referrer",
      "Set-Cookie": exchangeCookie + "=" + key + flags + "60",
    },
  });
}

export async function exchangeSignup(
  req: Request,
  origin: string,
  flow: Pick<ReturnType<typeof wordpressFlow>, "redeemSignup" | "clearCookie">,
  onLogin?: (session: { userId: string; workspaceId: string }) => Promise<void>,
) {
  const denied = () =>
    Response.json(
      { step: "unavailable" },
      { status: 403, headers: { "Cache-Control": "no-store" } },
    );
  if (
    req.method !== "POST" ||
    !origin.startsWith("https://") ||
    new URL(req.url).origin !== origin ||
    req.headers.get("origin") !== origin ||
    req.headers.get("content-type") !== "application/json"
  )
    return denied();
  const pairs = (req.headers.get("cookie") ?? "")
    .split(";")
    .map((c) => c.trim());
  function read(name: string) {
    const found = pairs.filter((c) => c.startsWith(name + "="));
    const value = found[0]?.slice(name.length + 1);
    return found.length === 1 && value && /^[a-f0-9]{64}$/.test(value)
      ? value
      : null;
  }
  const browser = read("__Host-veloce-wp");
  const key = read(exchangeCookie);
  if (!browser || !key) return denied();
  try {
    const result = await flow.redeemSignup(handoffDigest(origin, browser, key));
    if (result.step === "unavailable") return denied();
    if (result.step === "signed-in" && onLogin) {
      const session = verifyClientJWT(result.token);
      if (!session || session.workspaceId !== result.workspaceId) return denied();
      await onLogin({ userId: session.userId, workspaceId: session.workspaceId });
    }
    const response = Response.json(result, {
      headers: { "Cache-Control": "private, no-store" },
    });
    response.headers.append("Set-Cookie", exchangeCookie + "=" + flags + "0");
    response.headers.append("Set-Cookie", flow.clearCookie);
    return response;
  } catch {
    return denied();
  }
}
