import { createHash,randomBytes,randomInt } from "node:crypto";
import { wordpressIdentity,wordpressNextStep } from "./wordpress-identity";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "./database.types";

import { createClientJWT, extractJWTFromHeader, verifyClientJWT, verifyPassword } from "./jwt";
import { verifyTOTP } from "./totp";
import { rateLimit } from "./rate-limit";
import { sendTransactionalEmail } from "./email-sender";
import { isDemoAccount } from "./demo";

type Member={member:string;tenant:string;binding:string};
type Credentials={authorization:string;password?:string;emailCode?:string;code?:string};
type Client=Parameters<typeof wordpressIdentity>[0];

export function wordpressFlow(db:SupabaseClient<Database>,client:Client) {
  const provider=wordpressIdentity(client);
  type Intent="link"|"unlink";
  function confirmation(binding:string,intent:Intent,code:string) {
    return createHash("sha256").update(JSON.stringify(["wp-email",client.clientId,binding,intent,code])).digest("hex");
  }
  async function memberFor(authorization:string,proof?:Credentials,intent?:Intent) {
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
    const binding=createHash("sha256").update(JSON.stringify([token,user.password_hash,
      user.totp_enabled,user.totp_secret,user.email,user.role])).digest("hex");
    const emailOnly=/^oauth:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(user.password_hash);
    if (proof) {
      if (user.totp_enabled && (!user.totp_secret || typeof proof.code!=="string" ||
          !/^\d{6}$/.test(proof.code) || !verifyTOTP(proof.code,user.totp_secret))) throw denied;
      if (emailOnly) {
        if (!intent || typeof proof.emailCode!=="string" || !/^\d{8}$/.test(proof.emailCode) ||
            await run("consume",{digest:confirmation(binding,intent,proof.emailCode)})!==true) throw denied;
      } else if (typeof proof.password!=="string" || !proof.password || proof.password.length>1024 ||
          !(await verifyPassword(proof.password,user.password_hash)).valid) throw denied;
    }
    return {member,tenant,binding,emailOnly,email:user.email};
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
  function signupDigest(browser:string, subject:string, email:string, ticket:string) {
    return createHash("sha256").update(JSON.stringify([
      "wordpress-signup-v1",client.clientId,client.redirectUri,browser,subject,email,ticket
    ])).digest("hex");
  }
  const cookie="__Host-veloce-wp";
  const flags="; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=";
  async function begin(actor?:Member) {
    const {state,url}=provider.begin();
    const browser=randomBytes(32).toString("hex");
    if(await run("begin",{digest:digest(state,browser,actor)})!==true) throw new Error("Cannot begin sign-in");
    return {url,cookie:cookie+"="+browser+flags+"600"};
  }
  async function finish(params:URLSearchParams,browser:string,actor?:Member,issueLogin=false) {
    if(!/^[a-f0-9]{64}$/.test(browser)) throw new Error("Invalid sign-in attempt");
    const identity=await provider.finish(params,async state=>
      await run("consume",{digest:digest(state,browser,actor)})===true);
    const {subject,email}=identity;
    if(actor) return {step:await run("link",{member:actor.member,tenant:actor.tenant,subject,email})===true
      ?"linked" as const:"unavailable" as const};
    const row=await run("lookup",{subject,email});
    if(row===true) return {step:"sign-in-to-link" as const};
    if(row===false) {
      if(isDemoAccount(email)) return {step:"unavailable" as const};
      const ticket=randomBytes(32).toString("hex");
      if(await run("begin",{digest:signupDigest(browser,subject,email,ticket)})!==true)
        throw new Error("Cannot prepare signup");
      return {step:"confirm-signup" as const,subject,email,ticket};
    }
    if(!row || typeof row!=="object" || Array.isArray(row) || typeof row.id!=="string" ||
      typeof row.workspace_id!=="string" || typeof row.role!=="string" ||
      typeof row.is_active!=="boolean" || typeof row.totp_enabled!=="boolean") return {step:"unavailable" as const};
    const membership={id:row.id,workspace_id:row.workspace_id,role:row.role,
      is_active:row.is_active,totp_enabled:row.totp_enabled};
    const decision = await wordpressNextStep(identity,{bySubject:async()=>[membership],emailInUse:async()=>true});
    // Sign only the already linked membership from this callback's database snapshot.
    // Never provision by email or mint login credentials on the linking path.
    if (decision.step !== "require-totp" && decision.step !== "continue-login")
      return {step:"unavailable" as const};
    if (!issueLogin) return decision;
    return issueCredentials(membership,email);
  }
  function issueCredentials(membership:{id:string;workspace_id:string;role:string;totp_enabled:boolean},email:string) {
    const role = membership.role;
    if (isDemoAccount(email) || (role !== "owner" && role !== "editor" && role !== "viewer"))
      return {step:"unavailable" as const};
    const address = email.trim().toLowerCase();
    if (membership.totp_enabled) {
      return {step:"totp-pending" as const,partialToken:createClientJWT(
        membership.workspace_id,membership.id,address,role,300,"totp_pending")};
    }
    return {step:"signed-in" as const,workspaceId:membership.workspace_id,email:address,role,token:createClientJWT(
      membership.workspace_id,membership.id,address,role)};
  }
  return {
    clearCookie:cookie+"="+flags+"0",
    begin:()=>begin(),
    // Server only. Never log the result or include it in a redirect.
    // Rehearsals default to decisions without issuing credentials.
    async finishCallback(request:Request, mode:"decision"|"login"="decision") {
      const url = new URL(request.url);
      const cookies = (request.headers.get("cookie") ?? "").split(";")
        .map(part => part.trim()).filter(part => part.startsWith(cookie + "="));
      const browser = cookies[0]?.slice(cookie.length + 1);
      if (request.method !== "GET" || url.origin + url.pathname !== client.redirectUri ||
          url.username || url.password || url.hash || cookies.length !== 1 ||
          !browser || !/^[a-f0-9]{64}$/.test(browser)) {
        throw new Error("Invalid sign-in attempt");
      }
      return finish(url.searchParams, browser, undefined, mode === "login");
    },
    finish:(params:URLSearchParams,browser:string)=>finish(params,browser),
    // Internal only. A future HTTP handler must require same-origin POST,
    // Turnstile and signup rate limits. Never put the ticket in a URL.
    async confirmSignup(browser:string, input:{subject:string;email:string;ticket:string;name:string;confirmed:boolean},handoff?:string) {
      const {subject,email,ticket,name,confirmed}=input;
      if(confirmed!==true || typeof browser!=="string" || !/^[a-f0-9]{64}$/.test(browser) ||
         typeof ticket!=="string" || !/^[a-f0-9]{64}$/.test(ticket) ||
         typeof subject!=="string" || !/^[1-9][0-9]{0,15}$/.test(subject) ||
         typeof email!=="string" || email.length>254 || isDemoAccount(email) ||
         typeof name!=="string" || !name.trim() || name.trim().length>80) return false;
      return await run("signup",{digest:signupDigest(browser,subject,email,ticket),subject,email,name:name.trim(),
        ...(handoff ? {handoff} : {})})===true;
    },
    async redeemSignup(digest:string) {
      const row=await run("redeem_signup",{digest});
      if (!row || typeof row !== "object" || Array.isArray(row) || row.is_active !== true ||
          typeof row.id !== "string" || !row.id || typeof row.workspace_id !== "string" || !row.workspace_id ||
          typeof row.email !== "string" || !row.email.trim() || typeof row.role !== "string" ||
          typeof row.totp_enabled !== "boolean") return {step:"unavailable" as const};
      return issueCredentials({id:row.id,workspace_id:row.workspace_id,role:row.role,
        totp_enabled:row.totp_enabled},row.email);
    },
    async status(authorization:string) {
      const {member,tenant,emailOnly}=await memberFor(authorization);
      const linked=await run("status",{member,tenant});
      if(typeof linked!=="boolean") throw new Error("Connection status unavailable");
      return {linked,emailOnly};
    },
    async sendCode(authorization:string,intent:Intent) {
      const actor=await memberFor(authorization);
      if (!actor.emailOnly || !(await rateLimit("wp-email:"+actor.member,2,1/300,"closed")).allowed) return false;
      const code=String(randomInt(100000000)).padStart(8,"0");
      const digest=confirmation(actor.binding,intent,code);
      if(await run("begin",{digest})!==true) return false;
      let sent=false;
      try {
        sent=await sendTransactionalEmail({
          to:actor.email,subject:"Confirm your WordPress.com account change",
          text:"Your Veloce code to "+intent+" WordPress.com is "+code+". It expires in 10 minutes. Enter it only in the Veloce session where you requested it. If you did not request this, ignore this email."
        });
        return sent;
      } finally {
        if (!sent) await run("consume",{digest});
      }
    },
    async beginLink(proof:Credentials) {
      return begin(await memberFor(proof.authorization,proof,"link"));
    },
    async finishLink(params:URLSearchParams,browser:string,authorization:string) {
      return finish(params,browser,await memberFor(authorization));
    },
    async unlink(proof:Credentials) {
      const actor=await memberFor(proof.authorization,proof,"unlink");
      return await run("unlink",{member:actor.member,tenant:actor.tenant})===true;
    },
  };
}
