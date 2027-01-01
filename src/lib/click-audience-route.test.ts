import { expect, it, vi } from "vitest";
import { GET, POST } from "../../app/api/clients/[workspaceId]/campaigns/[id]/click-audience/route";
vi.mock("@/lib/with-workspace", () => ({
  withWorkspace: (fn: unknown, options: { minRole: string }) => {
    if (options.minRole !== "editor") throw new Error("Requires editor");
    return fn;
  },
}));
const id = "11111111-1111-4111-8111-111111111111";
const rpc = vi.hoisted(() => vi.fn());
vi.mock("@/lib/supabase", () => ({ getSupabaseClient: () => ({rpc}) }));
vi.mock("@/lib/audit-log", () => ({ audit: vi.fn(), AUDIT_ACTIONS: {LIST_CREATED:"list_created"} }));
vi.stubEnv("JWT_SECRET","synthetic-test-key");
async function run(missing = false, body?: object, actor = "test") {
  const filters: string[] = [];
  const from = vi.fn((table: string) => {
    const data = table === "campaign_events" ? [{id:1,subscriber_id:"a",email:"fan@example.invalid"}] : [{id:"a",email:"fan@example.invalid"}];
    const q = {
      eq(k: string, v: unknown) { filters.push([table,k,v].join("/")); return q; },
      in: () => q, gte: () => q, lt: () => q, select: () => q, order: () => q, limit: () => q,
      maybeSingle: () => ({data:missing ? null : {id,last_sent_at:"2026-01-01T00:00:00Z"}}),
      then: (resolve: (result: unknown) => void) => resolve({ data, error:null }),
    };
    return q;
  });
  const runHandler = (body ? POST : GET) as unknown as (args: object) => Promise<Response>;
  const response = await runHandler({db:{from},req:{json:async()=>body},ctx:{workspaceId:"test",userId:actor},params:{id}});
  return {response, filters, from};
}
it("scopes all reads and requires current permissions before reporting matches", async () => {
  const {response, filters} = await run();
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({campaign_id:id,as_of:expect.any(String),receipt:expect.any(String),events:1,unlinked_events:0,linked_ids:1,matched:1});
  expect(filters).toEqual(expect.arrayContaining([
    "campaigns/workspace_id/test","campaigns/id/"+id,"campaigns/status/sent","campaigns/channel/email",
    "campaign_events/workspace_id/test","campaign_events/event_type/click","campaign_events/campaign_id/"+id,
    "subscribers/workspace_id/test","subscribers/confirmed/true","subscribers/suppressed/false",
    "subscribers/consent_email_marketing/true","subscribers/consent_analytics_tracking/true",
  ]));
});
it("stops before reading events when no scoped campaign matches", async () => {
  const {response,from} = await run(true);
  expect(response.status).toBe(404);
  expect(from).toHaveBeenCalledTimes(1);
});

it("binds a review to its actor and refuses supplied membership", async () => {
  const {receipt} = await (await run()).response.json();
  expect((await run(false,{name:"Test",receipt},"other")).response.status).toBe(409);
  expect((await run(false,{name:"Test",receipt,ids:["a"]})).response.status).toBe(400);
  expect(rpc).not.toHaveBeenCalled();
  rpc.mockResolvedValueOnce({data:1,error:null});
  const saved = await run(false,{name:" Test ",receipt});
  expect(saved.response.status).toBe(201);
  expect(rpc).toHaveBeenCalledWith("save_click_list",expect.objectContaining({p_list:receipt.split(".")[0],p_name:"Test",p_members:{a:"fan@example.invalid"}}));
});

it("expires the receipt before any writes, even with identical membership", async () => {
  rpc.mockClear();
  vi.useFakeTimers();
  try {
    const {receipt} = await (await run()).response.json();
    vi.advanceTimersByTime(600001);
    expect((await run(false,{name:"Expired",receipt})).response.status).toBe(409);
    expect(rpc).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});
