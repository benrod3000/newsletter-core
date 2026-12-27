import { POST, GET as openCheck } from "../../../app/api/auth/oauth/wordpress/check/route";
import { afterEach, expect, test, vi } from "vitest";
import { GET } from "../../../app/api/auth/oauth/wordpress/callback/route";

const origin = "https://newsletter-core.vercel.app";
const callback = origin + "/api/auth/oauth/wordpress/callback";
const query = "?error=access_denied&state=" + "a".repeat(64);

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

test("registered callback recognizes cancellation only in explicit rehearsal mode", async () => {
  const network = vi.fn();
  vi.stubGlobal("fetch", network);
  vi.stubEnv("WORDPRESS_LINK_ORIGIN", origin);
  vi.stubEnv("WORDPRESS_LINK_PREFLIGHT", undefined);
  expect((await GET(new Request(callback + query))).status).toBe(404);
  vi.stubEnv("WORDPRESS_LINK_PREFLIGHT", "true");
  const result = await GET(new Request(callback + query));
  expect(result.status).toBe(200);
  expect(await result.json()).toEqual({ status: "cancelled" });
  expect(result.headers.get("cache-control")).toContain("no-store");
  expect(result.headers.get("referrer-policy")).toBe("no-referrer");
  for (const url of [
    callback + query + "&code=fixture",
    callback + query + "&error=access_denied",
    callback + query + "&state=duplicate",
    callback + "?error=access_denied",
    callback + "?code=fixture",
    callback + query.slice(0, -1),
    callback.replace(origin, "https://other.invalid") + query,
  ]) {
    const response = await GET(new Request(url));
    expect(response.status).toBe(404);
    expect(response.headers.has("location")).toBe(false);
    expect(await response.json()).toEqual({ status: "disabled" });
  }
  expect(network).not.toHaveBeenCalled();
});

function preview() {
  const key = "p".repeat(48);
  const url = origin+"/api/auth/oauth/wordpress/check";
  const env = {VERCEL_ENV:"preview",WORDPRESS_CHECK_ENABLED:"true",WORDPRESS_CHECK_ORIGIN:origin,
    WORDPRESS_CHECK_KEY:key,WORDPRESS_CLIENT_ID:"123",WORDPRESS_CLIENT_SECRET:"fixture",
    KV_REST_API_URL:"https://kv.invalid",KV_REST_API_TOKEN:"fixture"};
  for (const [name,value] of Object.entries(env)) vi.stubEnv(name,value);
  const submit = (value=key,source=origin) => POST(new Request(url,{method:"POST",
    headers:{origin:source,"content-type":"application/x-www-form-urlencoded"},
    body:new URLSearchParams({key:value}).toString()}));
  return {submit,url,key};
}

test("check requires an isolated preview, matching origin and operator key",async()=>{
  const network = vi.fn();
  vi.stubGlobal("fetch",network);
  const {url,key,submit}=preview();
  expect((await openCheck(new Request(url))).status).toBe(200);
  expect((await submit("wrong")).status).toBe(404);
  expect((await submit(key,"https://other.invalid")).status).toBe(404);
  vi.stubEnv("VERCEL_ENV","production");
  expect((await openCheck(new Request(url))).status).toBe(404);
  expect((await submit()).status).toBe(404);
  expect((await GET(new Request(callback+query))).status).toBe(404);
  vi.stubEnv("VERCEL_ENV","preview");
  vi.stubEnv("WORDPRESS_CLIENT_SECRET",undefined);
  expect((await submit()).status).toBe(404);
  expect(network).not.toHaveBeenCalled();
});

test.each(["success","cancel","unverified","store unavailable"])("preview %s consumes one browser-bound attempt",async scenario=>{
  const {submit}=preview();
  const pending = new Set<string>();
  let exchanges = 0;
  const network = vi.fn(async (url:string,init:RequestInit) => {
    if (url === "https://kv.invalid") {
      if (scenario === "store unavailable") return new Response(null,{status:503});
      const [op,key,...args] = JSON.parse(String(init.body));
      expect(key).toMatch(/^veloce:wp-check:[a-f0-9]{64}$/);
      if (op === "SET") {
        expect(args).toEqual(["1","NX","EX",300]);
        pending.add(key);
        return Response.json({result:"OK"});
      }
      return Response.json({result:Number(pending.delete(key))});
    }
    if (url === "https://public-api.wordpress.com/oauth2/token") {
      exchanges++;
      return Response.json({scope:"auth",access_token:"temporary"});
    }
    if (url === "https://public-api.wordpress.com/rest/v1.1/me")
      return Response.json({ID:12,verified:true,email_verified:scenario!=="unverified",email:"pilot@example.invalid"});
    throw Error("Unexpected network access");
  });
  vi.stubGlobal("fetch",network);
  const start = await submit();
  if (scenario === "store unavailable") {
    expect(start.status).toBe(404);
    expect(start.headers.has("location")).toBe(false);
    return;
  }
  expect(start.status).toBe(303);
  const redirect = new URL(start.headers.get("location")!);
  expect(redirect.searchParams.get("redirect_uri")).toBe(callback);
  expect(redirect.searchParams.get("scope")).toBe("auth");
  const cookie = start.headers.get("set-cookie")!.split(";")[0];
  const state = redirect.searchParams.get("state");
  const finish = (pair=cookie,query="code=fixture") =>
    GET(new Request(callback+"?state="+state+"&"+query,{headers:{cookie:pair}}));
  expect((await finish(cookie+"; "+cookie)).status).toBe(404);
  expect((await finish("__Host-veloce-wp-check="+"0".repeat(64))).status).toBe(400);
  expect(exchanges).toBe(0);
  const result = await finish(cookie,scenario==="cancel"?"error=access_denied":"code=fixture");
  expect(await result.json()).toEqual({status:scenario==="success"?"verified":"incomplete"});
  expect(result.headers.get("set-cookie")).toContain("Max-Age=0");
  expect(result.headers.get("cache-control")).toContain("no-store");
  expect((await finish()).status).toBe(400);
  expect(exchanges).toBe(scenario==="cancel"?0:1);
  expect(pending.size).toBe(0);
});
