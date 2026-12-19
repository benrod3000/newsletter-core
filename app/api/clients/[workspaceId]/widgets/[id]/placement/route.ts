import { withWorkspace } from "@/lib/with-workspace";
import { getSupabaseClient } from "@/lib/supabase";
import { domainProof, type Proof } from "@/lib/placement-domain";
import { rateLimit } from "@/lib/rate-limit";
import { isUuid } from "@/lib/route-params";

export const POST = withWorkspace<{workspaceId:string;id:string}>(async ({ctx,params,req}) => {
  const reply = (status:string, data:unknown=null) => Response.json({status,data},{headers:{"Cache-Control":"private, no-store"}});
  if (process.env.PLACEMENT_VERIFICATION !== "true") return reply("disabled");
  if (!isUuid(params.id) || !req.headers.get("content-type")?.startsWith("application/json")) return reply("invalid");
  const body = await req.json().catch(()=>null);
  const { workspaceId:ws, userId:actor } = ctx;
  const form = params.id;
  const db = getSupabaseClient();
  async function run(op:string, proof?:Proof | {value:string}) {
    const result=await db.rpc("placement_action",{op,ws,actor,form_id_arg:form,payload:proof ? {...proof} : {}});
    if (result.error) throw new Error("Placement unavailable");
    return result.data;
  }
  if (body?.action==="status") {
    const current = await run("current") as Proof|null;
    const pending = current && current.expires > Date.now() ? {
      name: "_veloce." + new URL(current.origin).hostname,
      origin: current.origin, value: current.value, expires: current.expires,
    } : null;
    return Response.json({status:"ready",data:await run("read"),pending},
      {headers:{"Cache-Control":"private, no-store"}});
  }
  if (body?.action==="cancel" && typeof body.value==="string") {
    return reply(await run("cancel",{value:body.value})===true?"cancelled":"unavailable");
  }
  if (body?.action==="revoke") return reply(await run("revoke")===true?"revoked":"unavailable");
  if (!["issue","verify"].includes(body?.action) || typeof body.origin!=="string") return reply("invalid");
  if (!(await rateLimit("placement:"+ws,12,0.1,"closed")).allowed) return reply("limited");
  const service=domainProof({
    replaceIfOwner:async p=>await run("issue",p)===true,
    currentIfOwner:async ()=>await run("current") as Proof|null,
    consumeAndApproveIfOwner:async p=>await run("approve",p)===true,
  });
  const scope={workspace:ws,form,placement:form,origin:body.origin};
  if (body.action==="issue") {
    const challenge=await service.issue(scope,actor);
    return reply(challenge?"issued":"invalid",challenge);
  }
  const status=await service.verify(scope,actor);
  return reply(status,status==="approved"?await run("read"):null);
},{minRole:"owner"});
