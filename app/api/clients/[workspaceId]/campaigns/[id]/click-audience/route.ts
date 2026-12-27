import { NextResponse } from "next/server";
import { withWorkspace } from "@/lib/with-workspace";
import { isUuid } from "@/lib/route-params";
import { fetchAllRows } from "@/lib/paginate";
import { reviewClicks, type Click } from "@/lib/click-audience";

export const GET = withWorkspace<{ workspaceId: string; id: string }>(
  async ({ db, ctx, params }) => {
    const reply = (body: object, status = 200) => NextResponse.json(body, {
      status, headers: { "Cache-Control": "private, no-store" },
    });
    if (!isUuid(params.id)) return reply({ error: "Invalid broadcast" }, 400);
    try {
      const end = new Date().toISOString();
      const { data: campaign, error } = await db.from("campaigns")
        .select("id,last_sent_at,created_at").eq("workspace_id", ctx.workspaceId)
        .eq("id", params.id).eq("channel", "email").eq("status", "sent").maybeSingle();
      if (error) throw error;
      if (!campaign) return reply({ error: "Broadcast unavailable" }, 404);
      const start = campaign.last_sent_at || campaign.created_at;
      if (!start || !(Date.parse(start) <= Date.parse(end))) throw new Error("Invalid send date");
      const clicks = await fetchAllRows<Click>((after, size) => {
        let q = db.from("campaign_events").select("id,subscriber_id,email")
          .eq("workspace_id", ctx.workspaceId).eq("campaign_id", campaign.id)
          .eq("event_type", "click").gte("occurred_at", start).lt("occurred_at", end)
          .order("id").limit(size);
        if (after !== null) q = q.gt("id", after);
        return q;
      }, { hardCap: 50000 });
      const result = await reviewClicks(clicks, async ids => {
        const { data, error } = await db.from("subscribers").select("id,email")
          .eq("workspace_id", ctx.workspaceId).in("id", ids)
          .eq("confirmed", true).eq("suppressed", false)
          .eq("consent_email_marketing", true).eq("consent_analytics_tracking", true);
        if (error || !data) throw new Error("Cannot verify permissions");
        return data;
      });
      return reply({ ...result, as_of: end, campaign_id: campaign.id });
    } catch {
      return reply({ error: "Click audience unavailable" }, 503);
    }
  }, { minRole: "editor" }
);
