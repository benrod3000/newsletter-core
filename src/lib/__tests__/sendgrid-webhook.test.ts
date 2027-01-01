import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NextRequest } from "next/server";
const { db } = vi.hoisted(() => ({ db: vi.fn() }));
vi.mock("@/lib/supabase", () => ({ getSupabaseClient: db }));
vi.mock("@/lib/logger", () => ({ logWarn: vi.fn() }));
import { POST } from "../../../app/api/webhooks/sendgrid/route";

const event = { email: "test@example.com", event: "bounce", timestamp: 1796083200, campaign_id: "c1", subscriber_id: "s1", sg_event_id: "event1" };
function request(events: unknown, secret = "test-secret") {
  return new Request("https://example.com/webhook", { method:"POST", headers:{"x-webhook-secret":secret}, body:JSON.stringify(events) }) as NextRequest;
}
const contact = { id: "s1", workspace_id: "w1", created_at: new Date(event.timestamp * 1000).toISOString() };
function setup(subscriber: unknown = contact, writeError = false) {
  const campaign = { select:vi.fn().mockReturnThis(), eq:vi.fn().mockReturnThis(), maybeSingle:vi.fn().mockResolvedValue({data:{workspace_id:"w1"},error:null}) };
  const read = {select:vi.fn().mockReturnThis(),eq:vi.fn().mockReturnThis(),maybeSingle:vi.fn().mockResolvedValue({data:subscriber,error:null})};
  const write = {eq:vi.fn().mockReturnThis(),then(resolve: (v: unknown)=>unknown) { return Promise.resolve(resolve({error:writeError?{message:"failed"}:null})); }};
  const update = vi.fn().mockReturnValue(write);
  const upsert = vi.fn().mockResolvedValue({error:null});
  const rpc = vi.fn().mockResolvedValue({data:"applied",error:null});
  db.mockReturnValue({rpc,from:vi.fn((table:string)=>table==="campaigns"?campaign:table==="campaign_events"?{upsert}:{...read,update})});
  return {read,write,update,upsert,rpc};
}
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("SENDGRID_WEBHOOK_SECRET","test-secret");
  vi.stubEnv("SENDGRID_WEBHOOK_PUBLIC_KEY","");
  vi.stubEnv("SENDGRID_ATOMIC_EVENTS","false");
});
describe("SendGrid webhook route", () => {
  it("rejects invalid authentication before querying the database", async () => {
    expect((await POST(request([event],"bad"))).status).toBe(401);
    expect(db).not.toHaveBeenCalled();
  });
  it("requires email, workspace and subscriber ID to agree", async () => {
    const {read,update,upsert} = setup(null);
    const response = await POST(request([event]));
    expect(response.status).toBe(200);
    expect(read.eq).toHaveBeenCalledWith("email",event.email);
    expect(read.eq).toHaveBeenCalledWith("workspace_id","w1");
    expect(read.eq).toHaveBeenCalledWith("id","s1");
    expect(update).not.toHaveBeenCalled();
    expect(upsert).not.toHaveBeenCalled();
  });
  it("returns a retryable failure rather than acknowledging a failed suppression", async () => {
    const {upsert}=setup(undefined,true);
    expect((await POST(request([event]))).status).toBe(503);
    expect(upsert).not.toHaveBeenCalled();
  });
  it("uses the same stored event ID for duplicate deliveries", async () => {
    const {upsert}=setup();
    expect((await POST(request([event,event]))).status).toBe(200);
    expect(upsert).toHaveBeenCalledTimes(2);
    expect(upsert.mock.calls[0][0].id).toBe(upsert.mock.calls[1][0].id);
    expect(upsert.mock.calls[0][1]).toEqual({onConflict:"id",ignoreDuplicates:true});
  });
  it("skips address-only events without an explicit tenant identity", async () => {
    const {update,upsert}=setup();
    expect((await POST(request([{...event,campaign_id:undefined,subscriber_id:undefined}]))).status).toBe(200);
    expect(update).not.toHaveBeenCalled();
    expect(upsert).not.toHaveBeenCalled();
  });
});

describe("atomic provider event processing", () => {
  it.each(["unsubscribe", "spamreport", "bounce"])("skips a pre-signup %s on every replay", async kind => {
    vi.stubEnv("SENDGRID_ATOMIC_EVENTS", "true");
    const { rpc, update, upsert } = setup(contact);
    const old = { ...event, event: kind, subscriber_id: undefined, timestamp: event.timestamp - 1 };
    const result = await POST(request([old, old]));
    expect(await result.json()).toMatchObject({ processed: 0, skipped: 2 });
    expect(rpc).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(upsert).not.toHaveBeenCalled();
  });
  it("does not round a later signup down to the event time", async () => {
    vi.stubEnv("SENDGRID_ATOMIC_EVENTS", "true");
    const { rpc } = setup({ ...contact, created_at: contact.created_at.replace(".000Z", ".000001+00:00") });
    const result = await POST(request([{ ...event, subscriber_id: undefined }]));
    expect(await result.json()).toMatchObject({ processed: 0, skipped: 1 });
    expect(rpc).not.toHaveBeenCalled();
  });
  it("keeps legacy suppression without writing pre-signup campaign history", async () => {
    const { update, upsert } = setup();
    const old = { ...event, subscriber_id: undefined, timestamp: event.timestamp - 1 };
    expect((await POST(request([old]))).status).toBe(200);
    expect(update).toHaveBeenCalledOnce();
    expect(upsert).not.toHaveBeenCalled();
  });
  it("requests a retry if the contact creation time cannot be read", async () => {
    vi.stubEnv("SENDGRID_ATOMIC_EVENTS", "true");
    const { rpc } = setup({ ...contact, created_at: null });
    expect((await POST(request([event]))).status).toBe(503);
    expect(rpc).not.toHaveBeenCalled();
  });
  it("uses one RPC and never performs the legacy writes", async () => {
    const {rpc,update,upsert}=setup();
    vi.stubEnv("SENDGRID_ATOMIC_EVENTS","true");
    expect((await POST(request([event]))).status).toBe(200);
    expect(rpc).toHaveBeenCalledWith("process_provider_suppression",expect.objectContaining({p_workspace_id:"w1",p_subscriber_id:"s1",p_campaign_id:"c1",p_event_type:"bounce"}));
    expect(update).not.toHaveBeenCalled();
    expect(upsert).not.toHaveBeenCalled();
  });
  it("does not fall back when the RPC fails", async () => {
    const {rpc,update,upsert}=setup();
    rpc.mockResolvedValue({data:null,error:{message:"database unavailable"}});
    vi.stubEnv("SENDGRID_ATOMIC_EVENTS","true");
    expect((await POST(request([event]))).status).toBe(503);
    expect(update).not.toHaveBeenCalled();
    expect(upsert).not.toHaveBeenCalled();
  });
  it("acknowledges a duplicate without claiming it was applied", async () => {
    const {rpc}=setup();
    rpc.mockResolvedValue({data:"duplicate",error:null});
    vi.stubEnv("SENDGRID_ATOMIC_EVENTS","true");
    const result=await POST(request([event]));
    expect(await result.json()).toMatchObject({processed:0,skipped:1});
  });
});
