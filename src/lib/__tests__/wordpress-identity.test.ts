import { afterEach, expect, it, vi } from "vitest";
import { wordpressIdentity } from "../wordpress-identity";

const client = {clientId:"123",secret:"private-example",redirectUri:"https://example.invalid/callback"};
const adapter = wordpressIdentity(client);
const profile = {verified:true,ID:42,email:"test@example.invalid",primary_blog:10};
afterEach(()=>{ vi.unstubAllGlobals(); });
function setup(user: unknown) {
  const request = vi.fn().mockResolvedValueOnce(Response.json({access_token:"test-token"}))
    .mockResolvedValueOnce(Response.json(user));
  vi.stubGlobal("fetch",request);
  const {state,url} = adapter.begin();
  const pending = new Set([state]);
  const finish = (query: URLSearchParams) => adapter.finish(query,async value=>pending.delete(value));
  return {request,finish,url,query:new URLSearchParams({code:"example",state})};
}
it("asks only for identity and returns no token or site rights",async()=>{
  const {request,finish,url,query} = setup(profile);
  expect(new URL(url).searchParams.get("scope")).toBe("auth");
  expect(url).not.toContain(client.secret);
  expect(new URL(url).searchParams.get("state")).toBe(query.get("state"));
  await expect(finish(query)).resolves.toEqual({provider:"wordpress.com",subject:"42",email:profile.email});
  expect(request.mock.calls[0][1].body.get("client_id")).toBe(client.clientId);
  expect(request.mock.calls[0][1].body.get("redirect_uri")).toBe(client.redirectUri);
  expect(request.mock.calls[1][1].headers.Authorization).toBe("Bearer test-token");
  await expect(finish(query)).rejects.toThrow();
  expect(request).toHaveBeenCalledTimes(2);
});
it("rejects denial, duplicate codes and unrelated state before exchange",async()=>{
  const {request,finish,query} = setup(profile);
  for (const key of ["state","code","error"]) {
    const copy=new URLSearchParams(query);
    if (key==="state") copy.set(key,"f".repeat(64));
    else copy.append(key,"denied");
    await expect(finish(copy)).rejects.toThrow();
  }
  expect(request).not.toHaveBeenCalled();
});
it.each([{verified:false},{verified:"true"},{ID:0},{email:"invalid"}])("rejects invalid profiles %j",async patch=>{
  const {finish,query}=setup({...profile,...patch});
  await expect(finish(query)).rejects.toThrow("could not be verified");
});
it("does not expose provider failures",async()=>{
  const {request,finish,query}=setup(profile);
  request.mockReset().mockRejectedValueOnce(new Error(client.secret));
  await expect(finish(query)).rejects.toThrow(/^WordPress.com identity could not be verified$/);
});
