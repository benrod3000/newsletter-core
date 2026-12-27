import { expect, it, vi } from "vitest";
import { GET } from "../../app/api/clients/[workspaceId]/campaigns/[id]/click-audience/route";
vi.mock("@/lib/with-workspace", () => ({
  withWorkspace: (fn: unknown, options: { minRole: string }) => {
    if (options.minRole !== "editor") throw new Error("Requires editor");
    return fn;
  },
}));
const id = "11111111-1111-4111-8111-111111111111";
async function run(missing = false) {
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
  const runHandler = GET as unknown as (args: object) => Promise<Response>;
  const response = await runHandler({db:{from},ctx:{workspaceId:"test"},params:{id}});
  return {response, filters, from};
}
it("scopes all reads and requires current permissions before reporting matches", async () => {
  const {response, filters} = await run();
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({campaign_id:id,as_of:expect.any(String),events:1,unlinked_events:0,linked_ids:1,matched:1});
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
