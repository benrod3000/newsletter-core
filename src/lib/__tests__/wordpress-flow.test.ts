import {afterEach,beforeEach,expect,it,vi} from "vitest";
import {wordpressFlow} from "../wordpress-flow";
import {createClientJWT} from "../jwt";
const mocks=vi.hoisted(()=>({limit:vi.fn(),password:vi.fn(),otp:vi.fn()}));
vi.mock("../rate-limit",()=>({rateLimit:mocks.limit}));
vi.mock("../totp",()=>({verifyTOTP:mocks.otp}));
vi.mock("../demo",()=>({isDemoAccount:(email:string)=>email==="demo@example.invalid"}));
vi.mock("../jwt",async importOriginal=>({...await importOriginal<typeof import("../jwt")>(),verifyPassword:mocks.password}));
const member="11111111-1111-4111-8111-111111111111",tenant="22222222-2222-4222-8222-222222222222";
const email="one@example.invalid";
function credentials(expires=300) {
  return {authorization:"Bearer "+createClientJWT(tenant,member,email,"owner",expires),password:"fixture",code:"123456"};
}
beforeEach(()=>{
  vi.stubEnv("JWT_SECRET","wordpress-flow-test-only");
  mocks.limit.mockResolvedValue({allowed:true});
  mocks.password.mockResolvedValue({valid:true});
  mocks.otp.mockReturnValue(true);
});
afterEach(()=>{vi.unstubAllGlobals();vi.unstubAllEnvs();vi.resetAllMocks()});
function fixture(){
  const states=new Set<string>();
  const rpc=vi.fn(async (_name:string,{op,payload}:{op:string;payload:Record<string,string>})=>{
    if(op==="begin") states.add(payload.digest);
    return {data:op==="consume"?states.delete(payload.digest):true,error:null};
  });
  const user={email,role:"owner",password_hash:"stored",totp_enabled:true,totp_secret:"secret"};
  const query={select:vi.fn().mockReturnThis(),eq:vi.fn().mockReturnThis(),single:vi.fn(async()=>({data:user,error:null}))};
  const flow=wordpressFlow({rpc,from:()=>query} as unknown as Parameters<typeof wordpressFlow>[0],
    {clientId:"123",secret:"fixture",redirectUri:"https://app.invalid/callback"});
  return {flow,user,rpc,query};
}
it("binds explicit linking to browser, full session and unchanged credentials",async()=>{
  const {flow,user,rpc}=fixture();
  const proof=credentials();
  const {url,cookie}=await flow.beginLink(proof);
  const browser=cookie.split(";")[0].split("=")[1];
  const params=new URL(url).searchParams;
  params.set("code","test");
  const request=vi.fn().mockResolvedValueOnce(Response.json({access_token:"fixture"}))
    .mockResolvedValueOnce(Response.json({verified:true,ID:42,email}));
  vi.stubGlobal("fetch",request);
  await expect(flow.finish(params,browser)).rejects.toThrow();
  await expect(flow.finishLink(params,browser,credentials(600).authorization)).rejects.toThrow();
  await expect(flow.finishLink(params,"b".repeat(64),proof.authorization)).rejects.toThrow();
  user.password_hash="changed";
  await expect(flow.finishLink(params,browser,proof.authorization)).rejects.toThrow();
  user.password_hash="stored";
  expect(request).not.toHaveBeenCalled();
  expect(await flow.finishLink(params,browser,proof.authorization)).toEqual({step:"linked"});
  expect(rpc).toHaveBeenLastCalledWith("wordpress_identity_action",{op:"link",payload:{member,tenant,subject:"42",email}});
  await expect(flow.finishLink(params,browser,proof.authorization)).rejects.toThrow();
  expect(request).toHaveBeenCalledTimes(2);
});
it.each(["beginLink","unlink"] as const)("requires current password, second factor and available limiter for %s",async action=>{
  const {flow,rpc,query}=fixture();
  const proof=credentials();
  const pending="Bearer "+createClientJWT(tenant,member,email,"owner",300,"totp_pending");
  await expect(flow[action]({...proof,authorization:pending})).rejects.toThrow();
  expect(query.single).not.toHaveBeenCalled();
  mocks.limit.mockResolvedValueOnce({allowed:false});
  await expect(flow[action](proof)).rejects.toThrow();
  mocks.password.mockResolvedValueOnce({valid:false});
  await expect(flow[action](proof)).rejects.toThrow();
  mocks.otp.mockReturnValueOnce(false);
  await expect(flow[action](proof)).rejects.toThrow();
  await expect(flow[action]({...proof,code:undefined})).rejects.toThrow();
  expect(rpc).not.toHaveBeenCalled();
  await flow[action](proof);
  expect(query.eq).toHaveBeenCalledWith("is_active",true);
  expect(mocks.limit).toHaveBeenCalledWith("wp-link:"+member,5,5/300,"closed");
  expect(rpc).toHaveBeenCalledTimes(1);
});
