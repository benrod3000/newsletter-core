import { it, expect, vi } from "vitest";
import { domainProof, type Proof, type PlacementStore } from "../placement-domain";

const scope = {workspace:"band",form:"tee",placement:"footer",origin:"https://shop.example.invalid"};
function setup() {
  const state = { active:true, now:0, row:null as Proof|null, records:[] as string[][] };
  const store:PlacementStore = {
    async replaceIfOwner(p) {
      if (!state.active || p.actor !== "owner") return false;
      state.row=p;
      return true;
    },
    async currentIfOwner() { return state.active ? state.row : null; },
    async consumeAndApproveIfOwner(p) {
      if (!state.active || state.row?.value!==p.value || p.expires<=state.now) return false;
      state.row=null;
      return true;
    },
  };
  const resolve=vi.fn(async (_name:string)=>state.records);
  return {state,resolve,api:domainProof(store,resolve,()=>state.now)};
}
it.each(["http://shop.example.invalid","https://127.0.0.1","https://localhost","https://shop.example.invalid/path","https://shop.example.invalid:8443","https://*.example.invalid","https://user@shop.example.invalid"])("rejects %s",async origin=>{
  const {api,resolve}=setup();
  expect(await api.issue({...scope,origin},"owner")).toBeNull();
  expect(resolve).not.toHaveBeenCalled();
});
it("rejects unapproved actors and mismatched scopes before DNS",async()=>{
  const {api,resolve}=setup();
  expect(await api.issue(scope,"editor")).toBeNull();
  await api.issue(scope,"owner");
  for(const key of Object.keys(scope)) {
    expect(await api.verify({...scope,[key]:key==="origin"?"https://other.example.invalid":"other"},"owner")).toBe("unavailable");
  }
  expect(await api.verify(scope,"editor")).toBe("unavailable");
  expect(resolve).not.toHaveBeenCalled();
});
it("joins chunks only within a single TXT record and consumes once",async()=>{
  const {api,state,resolve}=setup();
  const old=await api.issue(scope,"owner");
  const proof=await api.issue(scope,"owner");
  const value=proof!.value;
  expect(value).not.toBe(old!.value);
  expect(proof!.name).toBe("_veloce.shop.example.invalid");
  state.records=[[old!.value],[value.slice(0,20)],[value.slice(20)]];
  expect(await api.verify(scope,"owner")).toBe("pending");
  state.records=[[value.slice(0,20),value.slice(20)]];
  const results=await Promise.all(Array.from({length:8},()=>api.verify(scope,"owner")));
  expect(results.filter(x=>x==="approved")).toHaveLength(1);
  expect(resolve).toHaveBeenCalledWith(proof!.name);
  expect(await api.verify(scope,"owner")).toBe("unavailable");
});
it.each(["expiry","revoked","replacement","timeout"])("fails closed on %s during resolution",async reason=>{
  const {api,state,resolve}=setup();
  const proof=await api.issue(scope,"owner");
  resolve.mockImplementationOnce(async()=>{
    if(reason==="expiry") state.now=proof!.expires;
    if(reason==="revoked") state.active=false;
    if(reason==="replacement") await api.issue(scope,"owner");
    if(reason==="timeout") throw Error("timeout");
    return [[proof!.value]];
  });
  expect(await api.verify(scope,"owner")).toBe(reason==="timeout"?"retry":"unavailable");
});
