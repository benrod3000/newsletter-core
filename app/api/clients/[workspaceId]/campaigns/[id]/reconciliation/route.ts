import { NextResponse } from "next/server";
import { withWorkspace } from "@/lib/with-workspace";
import { getSupabaseClient } from "@/lib/supabase";
import { isUuid } from "@/lib/route-params";

export const GET = withWorkspace<{ workspaceId: string; id: string }>(
  async ({ ctx, params }) => {
    if (!isUuid(params.id)) return NextResponse.json({ error: "Invalid campaign ID" }, { status: 422 });
    const db = getSupabaseClient();
    const { data: campaign, error } = await db.from("campaigns")
      .select("id, delivery_attempt_id").eq("id", params.id).eq("workspace_id", ctx.workspaceId).maybeSingle();
    if (error) return NextResponse.json({ error: "Could not load campaign" }, { status: 500 });
    if (!campaign) return NextResponse.json({ error: "Campaign not found" }, { status: 404 });
    if (!campaign.delivery_attempt_id) return NextResponse.json({ candidates: [], legacy: true });
    const { data: job, error: jobError } = await db.from("campaign_jobs")
      .select("id").eq("campaign_id", campaign.id).eq("workspace_id", ctx.workspaceId)
      .eq("delivery_attempt_id", campaign.delivery_attempt_id).maybeSingle();
    if (jobError) return NextResponse.json({ error: "Could not load delivery job" }, { status: 500 });
    if (!job) return NextResponse.json({ candidates: [], jobId: null });
    const cutoff = new Date(Date.now() - 15 * 60 * 1000).toISOString();
    const { data, error: recipientError, count } = await db.from("campaign_job_recipients")
      .select("subscriber_id, dispatch_started_at, error", { count: "exact" })
      .eq("job_id", job.id).eq("workspace_id", ctx.workspaceId).eq("status", "pending")
      .lt("dispatch_started_at", cutoff).order("dispatch_started_at").limit(100);
    if (recipientError) return NextResponse.json({ error: "Could not load reconciliation candidates" }, { status: 500 });
    return NextResponse.json({ jobId: job.id, candidates: data ?? [], total: count, readOnly: true });
  }, { minRole: "editor" }
);
