import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { wordpressIdentity } from "./wordpress-identity";

// Operator-only identity check. No workspace lookup, session or account writes.
const cookie = "__Host-veloce-wp-check";
const flags = "; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=";
const headers = {
  "Cache-Control":"private, no-store",
  "Referrer-Policy":"no-referrer",
  "Content-Security-Policy":"default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self' https://public-api.wordpress.com",
  "X-Robots-Tag":"noindex",
};
const disabled = () => Response.json({status:"disabled"},{status:404,headers});
const hash = (s:string) => createHash("sha256").update(s).digest();

function configuration(request:Request) {
  const env = process.env;
  const origin = env.WORDPRESS_CHECK_ORIGIN;
  const key = env.WORDPRESS_CHECK_KEY;
  const clientId = env.WORDPRESS_CLIENT_ID;
  const secret = env.WORDPRESS_CLIENT_SECRET;
  const kv = env.KV_REST_API_URL;
  const token = env.KV_REST_API_TOKEN;
  if (env.VERCEL_ENV !== "preview" || env.WORDPRESS_CHECK_ENABLED !== "true" ||
      env.WORDPRESS_LINK_PREFLIGHT === "true" || !origin?.startsWith("https://") ||
      new URL(request.url).origin !== origin || !key || key.length < 32 ||
      !clientId || !/^\d+$/.test(clientId) || !secret?.trim() ||
      !kv?.startsWith("https://") || !token) return null;
  const redirectUri = origin+"/api/auth/oauth/wordpress/callback";
  const provider = wordpressIdentity({clientId,secret,redirectUri});

  // Store only a digest and a constant marker for five minutes. DEL consumes it once.
  async function state(op:"SET"|"DEL", value:string, browser:string) {
    const id = "veloce:wp-check:"+hash(JSON.stringify([redirectUri,clientId,value,browser])).toString("hex");
    const command = op === "SET" ? [op,id,"1","NX","EX",300] : [op,id];
    const response = await fetch(kv!,{
      method:"POST",headers:{Authorization:"Bearer "+token,"Content-Type":"application/json"},
      body:JSON.stringify(command),redirect:"error",cache:"no-store",signal:AbortSignal.timeout(5000)
    });
    if (!response.ok) return false;
    const data = await response.json();
    return !data.error && data.result === (op === "SET" ? "OK" : 1);
  }
  return {origin,key,provider,state};
}

export async function startCheck(request:Request) {
  const config = configuration(request);
  if (!config) return disabled();
  if (request.method === "GET") {
    return new Response(`<!doctype html><html lang="en"><title>Veloce | WordPress check</title>
      <meta name="viewport" content="width=device-width, initial-scale=1">
      <main><h1>Check WordPress.com sign-in</h1>
      <p>This checks your WordPress.com identity. It won't create a workspace or sign you into Veloce.</p>
      <form method="post"><label>Preview access key <input type="password" name="key" required autocomplete="off"></label>
      <button>Continue to WordPress.com</button></form></main></html>`,
      {headers:{...headers,"Content-Type":"text/html; charset=utf-8"}});
  }
  if (request.method !== "POST" || request.headers.get("origin") !== config.origin ||
      request.headers.get("content-type") !== "application/x-www-form-urlencoded") return disabled();
  try {
    const input = new URLSearchParams(await request.text());
    if (input.getAll("key").length !== 1 || !timingSafeEqual(hash(input.get("key")!),hash(config.key))) return disabled();
    const attempt = config.provider.begin();
    const browser = randomBytes(32).toString("hex");
    if (!await config.state("SET",attempt.state,browser)) return disabled();
    return new Response(null,{status:303,headers:{...headers,Location:attempt.url,
      "Set-Cookie":cookie+"="+browser+flags+"300"}});
  } catch { return disabled(); }
}

export async function finishCheck(request:Request) {
  const config = configuration(request);
  if (!config || request.method !== "GET") return disabled();
  const pairs = (request.headers.get("cookie") ?? "").split(";").map(s=>s.trim()).filter(s=>s.startsWith(cookie+"="));
  const browser = pairs[0]?.slice(cookie.length+1);
  if (pairs.length !== 1 || !browser || !/^[a-f0-9]{64}$/.test(browser)) return disabled();
  const result = (verified:boolean) => Response.json({status:verified?"verified":"incomplete"},{
    status:verified?200:400,headers:{...headers,"Set-Cookie":cookie+"="+flags+"0"}
  });
  try {
    await config.provider.finish(new URL(request.url).searchParams,value=>config.state("DEL",value,browser));
    return result(true);
  } catch { return result(false); }
}
