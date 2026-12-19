import { wordpressFlow } from "@/lib/wordpress-flow";
import { getSupabaseClient } from "@/lib/supabase";

const path="/api/auth/wordpress/link";
function config(){
  if(process.env.WORDPRESS_LINK_PREFLIGHT==="true") return null;
  const origin=process.env.WORDPRESS_LINK_ORIGIN;
  const clientId=process.env.WORDPRESS_CLIENT_ID;
  const secret=process.env.WORDPRESS_CLIENT_SECRET;
  if(process.env.WORDPRESS_LINK_ENABLED!=="true" || !origin || !clientId || !secret ||
    !URL.canParse(origin) || new URL(origin).origin!==origin || !origin.startsWith("https://")) return null;
  return {origin,clientId,secret,redirectUri:origin+path};
}
const headers={"Cache-Control":"private, no-store","Referrer-Policy":"no-referrer"};
function reply(status:string,cookie?:string) {
  return Response.json({status},{headers:cookie?{...headers,"Set-Cookie":cookie}:headers});
}

// Relay only the provider response. The signed-in client completes the operation via POST.
export function GET(req:Request) {
  const query=new URL(req.url).searchParams;
  const origin=process.env.WORDPRESS_LINK_ORIGIN;
  const dry=process.env.WORDPRESS_LINK_PREFLIGHT==="true";
  if(dry && (query.get("error")!=="access_denied" || query.has("code") || query.getAll("error").length!==1))
    return reply("disabled");
  if(!origin || !origin.startsWith("https://") || !URL.canParse(origin) || new URL(origin).origin!==origin ||
     (!dry && !config())) return reply("disabled");
  const state=query.get("state"),code=query.get("code");
  const result=new URLSearchParams();
  if(state && /^[a-f0-9]{64}$/.test(state) && query.getAll("state").length===1) {
    result.set("state",state);
    if(!query.has("error") && code && code.length<=2048 && query.getAll("code").length===1) result.set("code",code);
  }
  return new Response(null,{status:303,headers:{...headers,Location:origin+"/dashboard/settings#wp-link="+result.toString()}});
}

export async function POST(req:Request) {
  const client=config();
  if(!client) return reply("disabled");
  if(req.headers.get("origin")!==client.origin || !req.headers.get("content-type")?.startsWith("application/json")) return reply("rejected");
  const authorization=req.headers.get("authorization")??"";
  try {
    const body=await req.json();
    const flow=wordpressFlow(getSupabaseClient(),client);
    if(body.action==="status") {
      const {linked,emailOnly}=await flow.status(authorization);
      return Response.json({status:linked?"linked":"unlinked",emailOnly},{headers});
    }
    if(body.action==="email" && (body.intent==="link" || body.intent==="unlink")) {
      return reply(await flow.sendCode(authorization,body.intent)?"sent":"rejected");
    }
    if(body.action==="finish"){
      const browser=req.headers.get("cookie")?.match(/(?:^|;\s*)__Host-veloce-wp=([a-f0-9]{64})(?:;|$)/)?.[1];
      if(!browser || typeof body.state!=="string") return reply("expired");
      const params=new URLSearchParams({state:body.state});
      if(typeof body.code==="string" && body.code.length<=2048) params.set("code",body.code);
      const outcome=await flow.finishLink(params,browser,authorization);
      return reply(outcome.step==="linked"?"linked":"rejected",flow.clearCookie);
    }
    const proof={authorization,password:body.password,emailCode:body.emailCode,code:body.code};
    if(body.action==="unlink") return reply(await flow.unlink(proof)?"unlinked":"rejected",flow.clearCookie);
    if(body.action==="begin"){
      const {url,cookie}=await flow.beginLink(proof);
      return Response.json({status:"redirect",url},{headers:{...headers,"Set-Cookie":cookie}});
    }
  } catch { return reply("rejected"); }
  return reply("rejected");
}
