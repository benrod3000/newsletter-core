import {afterEach,expect,it,vi} from "vitest";
import {wordpressFlow} from "../wordpress-flow";
afterEach(()=>vi.unstubAllGlobals());
it("binds link attempts to browser, membership and intent before token exchange",async()=>{
  const states=new Set<string>();
  const rpc=vi.fn(async (_name:string,{op,payload}:{op:string;payload:Record<string,string>})=>{
    if(op==="begin") states.add(payload.digest);
    return {data:op==="consume"?states.delete(payload.digest):true,error:null};
  });
  const flow=wordpressFlow({rpc} as unknown as Parameters<typeof wordpressFlow>[0],
    {clientId:"123",secret:"fixture",redirectUri:"https://app.invalid/callback"});
  const actor={member:"member",tenant:"test"};
  const {url,cookie}=await flow.begin(actor);
  const browser=cookie.split(";")[0].split("=")[1];
  const params=new URL(url).searchParams;
  params.set("code","test");
  const request=vi.fn().mockResolvedValueOnce(Response.json({access_token:"fixture"}))
    .mockResolvedValueOnce(Response.json({verified:true,ID:42,email:"one@example.invalid"}));
  vi.stubGlobal("fetch",request);
  await expect(flow.finish(params,browser)).rejects.toThrow();
  await expect(flow.finish(params,browser,{...actor,tenant:"other"})).rejects.toThrow();
  await expect(flow.finish(params,"b".repeat(64),actor)).rejects.toThrow();
  expect(request).not.toHaveBeenCalled();
  expect(await flow.finish(params,browser,actor)).toEqual({step:"linked"});
  expect(rpc).toHaveBeenLastCalledWith("wordpress_identity_action",{op:"link",payload:{...actor,subject:"42",email:"one@example.invalid"}});
  await expect(flow.finish(params,browser,actor)).rejects.toThrow();
  expect(request).toHaveBeenCalledTimes(2);
});
