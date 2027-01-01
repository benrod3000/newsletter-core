import {it, expect, vi, beforeEach} from "vitest";
import {NextRequest} from "next/server";
import {POST} from "../../../app/api/clients/[workspaceId]/test-provider/route";

const mocks=vi.hoisted(()=>({send:vi.fn(),single:vi.fn()}));
vi.mock("../email-sender",()=>({sendEmail:mocks.send}));
vi.mock("../supabase",()=>({getSupabaseClient:()=>({
  from:()=>({select:()=>({eq:()=>({single:mocks.single})})})
})}));
vi.mock("../with-workspace",()=>({
  withWorkspace:(fn:(input:unknown)=>unknown, options:{minRole:string})=>()=>{
    expect(options.minRole).toBe("owner");
    return fn({ctx:{email:"owner@example.invalid"},params:{workspaceId:"fixture"}});
  }
}));
const saved={sandbox_mode:false,email_provider:"resend",resend_api_key:"fixture",sender_email:"sender@example.invalid",ses_from_email:"old@example.invalid"};
beforeEach(()=>{vi.resetAllMocks();mocks.single.mockResolvedValue({data:saved});});
const run=()=>POST(new NextRequest("http://localhost/test",{method:"POST"}),{params:Promise.resolve({workspaceId:"fixture"})});
it.each([{sandbox_mode:true},{sandbox_mode:null},{resend_api_key:null},{email_provider:"ses"},{email_provider:"sendgrid"},{email_provider:"unknown"},{sender_email:"",ses_from_email:null}])("blocks an unusable configuration %j",async patch=>{
  mocks.single.mockResolvedValue({data:{...saved,...patch}});
  expect((await run()).ok).toBe(false);
  expect(mocks.send).not.toHaveBeenCalled();
});
it("reports failure without leaking provider details",async()=>{
  mocks.send.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error("private provider detail"));
  for(let n=0;n<2;n++){
    const result=await run();
    expect(result.status).toBe(502);
    expect(await result.text()).not.toContain("private provider detail");
  }
});
it("uses the campaign sender, names Resend and reports only acceptance",async()=>{
  mocks.send.mockResolvedValue(true);
  const result=await run();
  expect(result.status).toBe(200);
  expect((await result.json()).message).toContain("Resend accepted");
  expect(mocks.send).toHaveBeenCalledWith(expect.objectContaining({from:saved.sender_email,to:"owner@example.invalid",html:expect.stringContaining("Resend")}),expect.objectContaining({provider:"resend"}));
});
