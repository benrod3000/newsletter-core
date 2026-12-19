import {afterEach,beforeEach,expect,it,vi} from "vitest";
import {GET,POST} from "../../../app/api/auth/wordpress/link/route";
const flow=vi.hoisted(()=>({status:vi.fn(),beginLink:vi.fn(),finishLink:vi.fn(),unlink:vi.fn(),clearCookie:"cleared"}));
vi.mock("../wordpress-flow",()=>({wordpressFlow:()=>flow}));
vi.mock("../supabase",()=>({getSupabaseClient:()=>({})}));
const origin="https://app.invalid",state="a".repeat(64),browser="b".repeat(64);
beforeEach(()=>{
  vi.stubEnv("WORDPRESS_LINK_ENABLED","true");vi.stubEnv("WORDPRESS_LINK_ORIGIN",origin);
  vi.stubEnv("WORDPRESS_CLIENT_ID","1");vi.stubEnv("WORDPRESS_CLIENT_SECRET","fixture");
});
afterEach(()=>{vi.unstubAllEnvs();vi.resetAllMocks()});
async function post(action:string,source=origin){
  return POST(new Request(origin,{method:"POST",headers:{origin:source,authorization:"Bearer example",
    "content-type":"application/json",cookie:"__Host-veloce-wp="+browser},
    body:JSON.stringify({action,state,code:"example",member:"ignored"})}));
}
it("requires explicit enablement and the configured origin",async()=>{
  expect(await (await post("status","https://other.invalid")).json()).toEqual({status:"rejected"});
  vi.stubEnv("WORDPRESS_LINK_ENABLED","false");
  expect(await (await post("status")).json()).toEqual({status:"disabled"});
  expect(flow.status).not.toHaveBeenCalled();
});
it("only forwards allowlisted callback fields to Settings",()=>{
  const response=GET(new Request(origin+"?code=ok&state="+state+"&next=other"));
  expect(response.headers.get("location")).toBe(origin+"/dashboard/settings#wp-link=state="+state+"&code=ok");
  expect(response.headers.get("referrer-policy")).toBe("no-referrer");
});
it("completes against the browser cookie and authenticated user",async()=>{
  flow.finishLink.mockResolvedValue({step:"linked"});
  const response=await post("finish");
  expect(await response.json()).toEqual({status:"linked"});
  expect(flow.finishLink).toHaveBeenCalledWith(expect.any(URLSearchParams),browser,"Bearer example");
  expect(response.headers.get("set-cookie")).toBe("cleared");
});

it("supports a cancellation-only preflight without secrets and disables writes even when enabled",async()=>{
  vi.stubEnv("WORDPRESS_LINK_PREFLIGHT","true");
  expect(await (await post("begin")).json()).toEqual({status:"disabled"});
  vi.stubEnv("WORDPRESS_CLIENT_SECRET","");
  vi.stubEnv("WORDPRESS_CLIENT_ID","");
  const query="?error=access_denied&state="+state;
  const redirect=GET(new Request(origin+query));
  expect(redirect.status).toBe(303);
  expect(redirect.headers.get("location")).toBe(origin+"/dashboard/settings#wp-link=state="+state);
  expect(GET(new Request(origin+query+"&code=synthetic")).headers.has("location")).toBe(false);
  expect(flow.beginLink).not.toHaveBeenCalled();
});
