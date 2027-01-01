import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { getSupabaseClient } from "@/lib/supabase";
import { audit, AUDIT_ACTIONS } from "@/lib/audit-log";
import { z } from "zod";
import { NextResponse } from "next/server";
import { withWorkspace } from "@/lib/with-workspace";
import { isUuid } from "@/lib/route-params";
import { fetchAllRows } from "@/lib/paginate";
import { reviewClicks, type Click } from "@/lib/click-audience";

const handler = (save: boolean) => withWorkspace<{ workspaceId: string; id: string }>(
  async ({ db, ctx, params, req }) => {
    const reply = (body: object, status = 200) => NextResponse.json(body, {
      status, headers: { "Cache-Control": "private, no-store" },
    });
    if (!isUuid(params.id)) return reply({ error: "Invalid broadcast" }, 400);
    try {
      const input = save ? z.object({
        name: z.string().trim().min(1).max(100),
        receipt: z.string().regex(/^[a-f0-9-]{36}\.\d{13}\.[a-f0-9]{64}$/),
      }).strict().safeParse(await req.json().catch(() => null)) : null;
      if (input && !input.success) return reply({error:"Invalid list request"},400);
      const body = input?.data;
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
      const members = new Map<string,string>();
      const result = await reviewClicks(clicks, async ids => {
        const { data, error } = await db.from("subscribers").select("id,email")
          .eq("workspace_id", ctx.workspaceId).in("id", ids)
          .eq("confirmed", true).eq("suppressed", false)
          .eq("consent_email_marketing", true).eq("consent_analytics_tracking", true);
        if (error || !data) throw new Error("Cannot verify permissions");
        return data;
      }, members);
      const key = process.env.JWT_SECRET;
      if (!key) throw new Error("No signing key");
      const [list, issued, signature] = body?.receipt.split(".") ?? [randomUUID(), String(Date.now())];
      const sorted = [...members].sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0);
      const mac = createHmac("sha256",key).update(JSON.stringify([
        "click-list-v1",ctx.workspaceId,ctx.userId,campaign.id,list,issued,sorted,
      ])).digest("hex");
      if (!body) return reply({ ...result, as_of: end, campaign_id: campaign.id,
        receipt: result.matched ? [list,issued,mac].join(".") : null });
      const age = Date.now() - Number(issued);
      if (!result.matched || age < 0 || age > 600000 || !isUuid(list) ||
          !timingSafeEqual(Buffer.from(signature),Buffer.from(mac))) {
        return reply({error:"Refresh the audience before saving"},409);
      }
      // Only this server-side transaction can recheck permissions and commit
      // both inserts together. The browser never supplies membership IDs.
      const {data: added, error: failure} = await getSupabaseClient().rpc("save_click_list", {
        p_workspace:ctx.workspaceId, p_actor:ctx.userId, p_campaign:campaign.id,
        p_list:list, p_name:body.name, p_members:Object.fromEntries(sorted),
      });
      if (failure?.code === "23505") return reply({error:"Check Lists for an existing save"},409);
      if (failure) throw failure;
      if (added === 0) return reply({error:"Audience changed"},409);
      if (added !== result.matched) throw new Error("Unconfirmed save");
      await audit(req,ctx,AUDIT_ACTIONS.LIST_CREATED,{list_id:list,name:body.name});
      return reply({list_id:list,added},201);
    } catch {
      return reply({ error: "Click audience unavailable" }, 503);
    }
  }, { minRole: "editor" }
);

export const GET = handler(false);
export const POST = handler(true);
