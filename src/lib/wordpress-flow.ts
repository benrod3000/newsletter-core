import { createHash,randomBytes } from "node:crypto";
import { wordpressIdentity,wordpressNextStep } from "./wordpress-identity";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "./database.types";

type Member={member:string;tenant:string};
type Client=Parameters<typeof wordpressIdentity>[0];

// Pass a member only for explicit linking, from a fresh fully authenticated session.
// Supply the same session identity at callback. Sign-in always omits it.
export function wordpressFlow(db:SupabaseClient<Database>,client:Client) {
  const provider=wordpressIdentity(client);
  async function run(op:string,payload:Record<string,string>) {
    const {data,error}=await db.rpc("wordpress_identity_action",{op,payload});
    if(error) throw new Error("WordPress.com connection unavailable");
    return data;
  }
  function digest(state:string,browser:string,actor?:Member) {
    return createHash("sha256").update(JSON.stringify(["wordpress.com",client.clientId,client.redirectUri,
      state,browser,actor?"link":"login",actor?.tenant,actor?.member])).digest("hex");
  }
  const cookie="__Host-veloce-wp";
  const flags="; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=";
  return {
    clearCookie:cookie+"="+flags+"0",
    async begin(actor?:Member) {
      const {state,url}=provider.begin();
      const browser=randomBytes(32).toString("hex");
      if(await run("begin",{digest:digest(state,browser,actor)})!==true) throw new Error("Cannot begin sign-in");
      return {url,cookie:cookie+"="+browser+flags+"600"};
    },
    async finish(params:URLSearchParams,browser:string,actor?:Member) {
      if(!/^[a-f0-9]{64}$/.test(browser)) throw new Error("Invalid sign-in attempt");
      const identity=await provider.finish(params,async state=>
        await run("consume",{digest:digest(state,browser,actor)})===true);
      const {subject,email}=identity;
      if(actor) return {step:await run("link",{member:actor.member,tenant:actor.tenant,subject,email})===true
        ?"linked" as const:"unavailable" as const};
      const row=await run("lookup",{subject,email});
      if(typeof row==="boolean") return {step:row?"sign-in-to-link" as const:"confirm-signup" as const};
      if(!row || typeof row!=="object" || Array.isArray(row) || typeof row.id!=="string" ||
        typeof row.workspace_id!=="string" || typeof row.role!=="string" ||
        typeof row.is_active!=="boolean" || typeof row.totp_enabled!=="boolean") return {step:"unavailable" as const};
      const membership={id:row.id,workspace_id:row.workspace_id,role:row.role,
        is_active:row.is_active,totp_enabled:row.totp_enabled};
      return wordpressNextStep(identity,{bySubject:async()=>[membership],emailInUse:async()=>true});
    },
    async unlink(actor:Member) {
      return await run("unlink",{member:actor.member,tenant:actor.tenant})===true;
    },
  };
}
