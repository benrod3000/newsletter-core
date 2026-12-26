import {beforeEach,expect,it,vi} from "vitest";
import {confirmWordPressRegistration} from "../wordpress-registration";
const mocks=vi.hoisted(()=>({verify:vi.fn(),limit:vi.fn(),signup:vi.fn()}));
vi.mock("../turnstile",()=>({verifyTurnstileToken:mocks.verify}));
vi.mock("../rate-limit",()=>({rateLimit:mocks.limit}));
vi.mock("../client-ip",()=>({getClientIp:()=>"test-ip"}));
vi.mock("../disposable-emails",()=>({isDisposableEmail:(email:string)=>email==="blocked@example.invalid"}));
const origin="https://example.invalid";
const browser="a".repeat(64);
const cookie="__Host-veloce-wp="+browser;
const body={email:"fan@example.invalid",name:"Band",subject:"42",ticket:"b".repeat(64),confirmed:true};
function run(fields={},headers={}) {
  const request=new Request(origin+"/test",{method:"POST",headers:{origin,cookie,"Content-Type":"application/json",...headers},
    body:JSON.stringify({...body,turnstile_token:"fixture",...fields})});
  return confirmWordPressRegistration(request,origin,{confirmSignup:mocks.signup});
}
beforeEach(()=>{
  vi.resetAllMocks();
  mocks.verify.mockResolvedValue(true);
  mocks.limit.mockResolvedValue({allowed:true});
  mocks.signup.mockResolvedValue(true);
});
it("passes only confirmed fields and the cookie binding",async()=>{
  expect(await run({role:"admin",browser:"fake"})).toBe(true);
  expect(mocks.limit).toHaveBeenCalledWith("signup:test-ip",3,3/60,"closed");
  expect(mocks.verify).toHaveBeenCalledWith("fixture");
  expect(mocks.signup).toHaveBeenCalledWith(browser,body);
});
it("rejects wrong origins, ambiguous cookies and missing input",async()=>{
  for(const headers of [{origin:"https://other.invalid"},{cookie:""},{cookie:cookie+"; "+cookie},{"Content-Type":"text/plain"}])
    expect(await run({},headers)).toBe(false);
  for(const input of [{confirmed:false},{name:" "},{turnstile_token:""},{email:"blocked@example.invalid"}])
    expect(await run(input)).toBe(false);
  expect(mocks.signup).not.toHaveBeenCalled();
});
it("does not write when verification fails or throttling is unavailable",async()=>{
  mocks.verify.mockResolvedValue(false);
  expect(await run()).toBe(false);
  mocks.limit.mockRejectedValue(new Error("offline"));
  expect(await run()).toBe(false);
  mocks.limit.mockResolvedValue({allowed:false});
  expect(await run()).toBe(false);
  expect(mocks.signup).not.toHaveBeenCalled();
});
