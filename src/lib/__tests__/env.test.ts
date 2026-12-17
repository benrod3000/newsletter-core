import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { assertRequiredEnv, resolveRedisCredentials } from "../env";

/**
 * Regression cover for a live outage of sorts: rate limiting was inactive in
 * production because Vercel's Upstash integration provisions KV_REST_API_* and
 * the limiter read only UPSTASH_REDIS_REST_*. Nothing failed, the limiter just
 * silently allowed everything.
 */

const REQUIRED = [
  "SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_ANON_KEY",
  "SUPABASE_JWT_SECRET", "JWT_SECRET", "ADMIN_HMAC_SECRET", "CRON_SECRET",
];

describe("database limiter configuration",()=>{
  it("does not require Redis credentials",()=>{
    const warn=vi.spyOn(console,"warn").mockImplementation(()=>{});
    for(const key of REQUIRED)vi.stubEnv(key,"ci");
    for(const key of ["KV_REST_API_URL","KV_REST_API_TOKEN","UPSTASH_REDIS_REST_URL","UPSTASH_REDIS_REST_TOKEN"])vi.stubEnv(key,undefined);
    try{assertRequiredEnv();expect(warn.mock.calls.some(c=>String(c[0]).includes("REDIS"))).toBe(false)}
    finally{warn.mockRestore();vi.unstubAllEnvs()}
  });
});

describe("resolveRedisCredentials", () => {
  const saved = { ...process.env };

  beforeEach(() => {
    for (const k of ["KV_REST_API_URL", "KV_REST_API_TOKEN",
                     "UPSTASH_REDIS_REST_URL", "UPSTASH_REDIS_REST_TOKEN"]) {
      delete process.env[k];
    }
  });
  afterEach(() => { process.env = { ...saved }; });

  it("returns nothing when unconfigured", () => {
    expect(resolveRedisCredentials()).toEqual({ url: undefined, token: undefined });
  });

  it("reads the Vercel integration's KV_ names", () => {
    process.env.KV_REST_API_URL = "https://kv.upstash.io";
    process.env.KV_REST_API_TOKEN = "kv-token";
    expect(resolveRedisCredentials()).toEqual({ url: "https://kv.upstash.io", token: "kv-token" });
  });

  it("reads the UPSTASH_ names", () => {
    process.env.UPSTASH_REDIS_REST_URL = "https://up.upstash.io";
    process.env.UPSTASH_REDIS_REST_TOKEN = "up-token";
    expect(resolveRedisCredentials()).toEqual({ url: "https://up.upstash.io", token: "up-token" });
  });

  it("prefers KV_ when both conventions are present", () => {
    process.env.KV_REST_API_URL = "https://kv.upstash.io";
    process.env.KV_REST_API_TOKEN = "kv-token";
    process.env.UPSTASH_REDIS_REST_URL = "https://up.upstash.io";
    process.env.UPSTASH_REDIS_REST_TOKEN = "up-token";
    expect(resolveRedisCredentials().url).toBe("https://kv.upstash.io");
  });

  it("mixes conventions rather than requiring a matching pair", () => {
    process.env.KV_REST_API_URL = "https://kv.upstash.io";
    process.env.UPSTASH_REDIS_REST_TOKEN = "up-token";
    expect(resolveRedisCredentials()).toEqual({ url: "https://kv.upstash.io", token: "up-token" });
  });
});
