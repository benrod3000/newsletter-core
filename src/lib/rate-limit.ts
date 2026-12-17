/** Shared database token bucket. Authentication and other closed routes
 * reject requests if the database cannot enforce the limit.
 */
import { createHmac } from "node:crypto";
import { getSupabaseClient } from "./supabase";
import { logError } from "./logger";

export interface RateLimitResult {
  allowed: boolean;
  retryAfter?: number;
  remaining: number;
  limit: number;
}
export type FailureMode = "open" | "closed";

export async function rateLimit(
  ip: string, maxTokens: number, refillRate: number, onFailure: FailureMode = "open"
): Promise<RateLimitResult> {
  const fallback: RateLimitResult = onFailure === "closed"
    ? { allowed:false,retryAfter:5,remaining:0,limit:maxTokens }
    : { allowed:true,remaining:maxTokens,limit:maxTokens };
  try {
    const secret=process.env.JWT_SECRET;
    if(!secret || !Number.isSafeInteger(maxTokens) || maxTokens<1 || maxTokens>1000 ||
      !Number.isFinite(refillRate) || refillRate<maxTokens/86400 || refillRate>1000) throw new Error("Invalid limiter configuration");
    // Domain-separated HMAC; the original composite key never reaches the database.
    const key=createHmac("sha256",secret).update(JSON.stringify(["veloce-rate-limit-v1",ip,maxTokens,refillRate])).digest("hex");
    const {data,error}=await getSupabaseClient().rpc("consume_rate_limit",{p_key:key,p_capacity:maxTokens,p_refill:refillRate});
    if(error) throw new Error("Rate limit database request failed");
    if(!data||typeof data!=="object"||Array.isArray(data)) throw new Error("Invalid rate limit reply");
    const {allowed,retryAfter,remaining,limit}=data;
    if(typeof allowed!=="boolean" || typeof remaining!=="number" || !Number.isSafeInteger(remaining) ||
      remaining<0 || remaining>maxTokens || limit!==maxTokens || typeof retryAfter!=="number" ||
      !Number.isSafeInteger(retryAfter) || (allowed?retryAfter!==0:retryAfter<1)) throw new Error("Invalid rate limit reply");
    return {allowed,remaining,limit:maxTokens,...(!allowed?{retryAfter}: {})};
  }catch(err){
    // Do not include the raw subject or hashed bucket in logs.
    logError(err,{scope:"rate-limit",onFailure});
    return fallback;
  }
}
