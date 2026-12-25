import { getClientIp } from "./client-ip";
import { rateLimit } from "./rate-limit";
import { isDisposableEmail } from "./disposable-emails";
import { verifyTurnstileToken } from "./turnstile";
import type { wordpressFlow } from "./wordpress-flow";

type Flow = Pick<ReturnType<typeof wordpressFlow>, "confirmSignup">;

// Internal boundary only. Call with the configured frontend origin, never a
// value derived from request headers. No public route or session issuance.
export async function confirmWordPressRegistration(req:Request,origin:string,flow:Flow) {
  try {
    if (!origin.startsWith("https://") || new URL(origin).origin!==origin ||
        req.method!=="POST" || req.headers.get("origin")!==origin ||
        req.headers.get("content-type")?.split(";")[0].trim().toLowerCase()!=="application/json") return false;
    const cookies=(req.headers.get("cookie")??"").split(";").map(c=>c.trim())
      .filter(c=>c.startsWith("__Host-veloce-wp="));
    if(cookies.length!==1) return false;
    const browser=cookies[0].match(/^__Host-veloce-wp=([a-f0-9]{64})$/)?.[1];
    if(!browser) return false;
    const ip=getClientIp(req);
    if(!(await rateLimit("signup:"+ip,3,3/60,"closed")).allowed) return false;
    const {subject,email,ticket,name,confirmed,turnstile_token:token}=await req.json();
    if(confirmed!==true || typeof name!=="string" || !name.trim() || name.trim().length>80 ||
       typeof subject!=="string" || !/^[1-9][0-9]{0,15}$/.test(subject) ||
       typeof ticket!=="string" || !/^[a-f0-9]{64}$/.test(ticket) ||
       typeof email!=="string" || email.length>254 || isDisposableEmail(email.trim().toLowerCase()) ||
       typeof token!=="string" || !token.trim() || token.length>2048 ||
       !(await verifyTurnstileToken(token))) return false;
    return await flow.confirmSignup(browser,{subject,email,ticket,name:name.trim(),confirmed:true});
  } catch {
    return false;
  }
}
