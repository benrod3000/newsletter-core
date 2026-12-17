import {describe,it,expect,vi,beforeEach,afterEach} from "vitest";
import {rateLimit} from "../rate-limit";
const {rpcMock}=vi.hoisted(()=>({rpcMock:vi.fn()}));
vi.mock("../supabase",()=>({getSupabaseClient:()=>({rpc:rpcMock})}));
vi.mock("../logger",()=>({logError:vi.fn()}));
beforeEach(()=>{rpcMock.mockReset();vi.stubEnv("JWT_SECRET","ci-only-key")});
afterEach(()=>vi.unstubAllEnvs());
describe("database rate limiter",()=>{
  it("honors server result and hashes the subject",async()=>{
    rpcMock.mockResolvedValue({data:{allowed:true,retryAfter:0,remaining:4,limit:5},error:null});
    expect(await rateLimit("login:192.0.2.1",5,5/60,"closed")).toEqual({allowed:true,remaining:4,limit:5});
    const args=rpcMock.mock.calls[0][1];
    expect(args).toMatchObject({p_capacity:5,p_refill:5/60});
    expect(args.p_key).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(args)).not.toContain("192.0.2.1");
    await rateLimit("login:192.0.2.1",5,5/60,"closed");
    expect(rpcMock.mock.calls[1][1].p_key).toBe(args.p_key);
    await rateLimit("reset:192.0.2.1",5,5/60,"closed");
    expect(rpcMock.mock.calls[2][1].p_key).not.toBe(args.p_key);
  });
  it("returns the retry interval on exhaustion",async()=>{
    rpcMock.mockResolvedValue({data:{allowed:false,retryAfter:12,remaining:0,limit:5},error:null});
    expect(await rateLimit("login:example",5,5/60,"closed")).toEqual({allowed:false,retryAfter:12,remaining:0,limit:5});
  });
  it("fails closed for errors, malformed replies and missing configuration",async()=>{
    rpcMock.mockResolvedValueOnce({data:null,error:{message:"unavailable"}})
      .mockResolvedValueOnce({data:{allowed:true,remaining:5,limit:10,retryAfter:0},error:null});
    expect((await rateLimit("login",5,5/60,"closed")).allowed).toBe(false);
    expect((await rateLimit("login",5,5/60,"closed")).allowed).toBe(false);
    vi.stubEnv("JWT_SECRET",undefined);
    expect((await rateLimit("login",5,5/60,"closed")).allowed).toBe(false);
    expect(rpcMock).toHaveBeenCalledTimes(2);
  });
  it("preserves explicit fail-open behavior for tracking",async()=>{
    rpcMock.mockRejectedValue(new Error("unavailable"));
    expect((await rateLimit("track",100,100,"open")).allowed).toBe(true);
  });
});
