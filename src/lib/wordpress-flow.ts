import { createHash,randomBytes } from "node:crypto";
import { wordpressIdentity,wordpressNextStep } from "./wordpress-identity";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "./database.types";

import { extractJWTFromHeader, verifyClientJWT, verifyPassword } from "./jwt";
import { verifyTOTP } from "./totp";
import { rateLimit } from "./rate-limit";
import { isDemoAccount } from "./demo";

type Member={member:string;tenant:string;binding:string};
type Credentials={authorization:string;password:string;code?:string};
type Client=Parameters<typeof wordpressIdentity>[0];

export function wordpressFlow(db:SupabaseClient<Database>,client:Client) {
  const provider=wordpressIdentity(client);
  async function memberFor(authorization:string,proof?:Credentials):Promise<Member> {
    const denied=new Error("WordPress.com account confirmation required");
    const token=extractJWTFromHeader(authorization);
    const session=token && verifyClientJWT(token);
    if (!session || isDemoAccount(session.email)) throw denied;
    const {userId:member,workspaceId:tenant}=session;
    if (proof && !(await rateLimit("wp-link:"+member,5,5/300,"closed")).allowed) throw denied;
    const {data:user,error}=await db.from("workspace_users")
      .select("password_hash,email,role,totp_enabled,totp_secret")
      .eq("id",member).eq("workspace_id",tenant).eq("is_active",true).single();
    if (error || !user || user.role!==session.role || isDemoAccount(user.email) ||
        user.email.trim().toLowerCase()!==session.email.trim().toLowerCase() ||
        typeof user.totp_enabled!=="boolean") throw denied;
    if (proof) {
      if (typeof proof.password!=="string" || !proof.password || proof.password.length>1024 ||
          !(await verifyPassword(proof.password,user.password_hash)).valid) throw denied;
      if (user.totp_enabled && (!user.totp_secret || typeof proof.code!=="string" ||
          !/^\d{6}$/.test(proof.code) || !verifyTOTP(proof.code,user.totp_secret))) throw denied;
    }
    const binding=createHash("sha256").update(JSON.stringify([token,user.password_hash,
      user.totp_enabled,user.totp_secret,user.email,user.role])).digest("hex");
    return {member,tenant,binding};
  }
  async function run(op:string,payload:Record<string,string>) {
    const {data,error}=await db.rpc("wordpress_identity_action",{op,payload});
    if(error) throw new Error("WordPress.com connection unavailable");
    return data;
  }
  function digest(state:string,browser:string,actor?:Member) {
    return createHash("sha256").update(JSON.stringify(["wordpress.com",client.clientId,client.redirectUri,
      state,browser,actor?"link":"login",actor?.tenant,actor?.member,actor?.binding])).digest("hex");
  }
  const cookie="__Host-veloce-wp";
  const flags="; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=";
  async function begin(actor?:Member) {
    const {state,url}=provider.begin();
    const browser=randomBytes(32).toString("hex");
    if(await run("begin",{digest:digest(state,browser,actor)})!==true) throw new Error("Cannot begin sign-in");
    return {url,cookie:cookie+"="+browser+flags+"600"};
  }
  async function finish(params:URLSearchParams,browser:string,actor?:Member) {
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
  }
  return {
    clearCookie:cookie+"="+flags+"0",
    begin:()=>begin(),
    finish:(params:URLSearchParams,browser:string)=>finish(params,browser),
    async status(authorization:string) {
      const {member,tenant}=await memberFor(authorization);
      const linked=await run("status",{member,tenant});
      if(typeof linked!=="boolean") throw new Error("Connection status unavailable");
      return linked;
    },
    async beginLink(proof:Credentials) {
      return begin(await memberFor(proof.authorization,proof));
    },
    async finishLink(params:URLSearchParams,browser:string,authorization:string) {
      return finish(params,browser,await memberFor(authorization));
    },
    async unlink(proof:Credentials) {
      const actor=await memberFor(proof.authorization,proof);
      return await run("unlink",{member:actor.member,tenant:actor.tenant})===true;
    },
  };
}
