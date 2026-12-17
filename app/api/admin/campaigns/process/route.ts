import { randomUUID } from "node:crypto";
import { campaignOutcome } from "@/lib/campaign-lifecycle";
import { NextRequest, NextResponse } from "next/server";
import { getSupabaseClient } from "@/lib/supabase";
import { sendCampaignBlast } from "@/lib/send-campaign";
import { getApiBaseUrl, parseGeoFilter } from "@/lib/geo-utils";
import { requireCronSecret } from "@/lib/cron-auth";
import { logError } from "@/lib/logger";

export const maxDuration = 120;

async function processScheduledCampaigns(req: NextRequest) {
  const auth = requireCronSecret(req);
  if (auth) return auth;
  const supabase = getSupabaseClient();
  const nowIso = new Date().toISOString();
  const baseUrl = getApiBaseUrl(req);
  const { data: dueCampaigns, error: dueError } = await supabase
    .from("campaigns")
    .select("id, workspace_id, updated_at, scheduled_for")
    .eq("status", "scheduled")
    .lte("scheduled_for", nowIso);
  if (dueError) return NextResponse.json({ error: "Failed to load scheduled campaigns" }, { status: 500 });
  let processed = 0, sent = 0, failures = 0;
  for (const candidate of dueCampaigns ?? []) {
    // Compare the selected revision AND scheduled time. A canceled and
    // rescheduled broadcast must never be sent by this stale invocation.
    if (!candidate.updated_at || !candidate.scheduled_for) { failures++; continue; }
    const claimStarted = new Date().toISOString();
    const attemptId = randomUUID();
    const { data: claimed, error: claimError } = await supabase
      .from("campaigns")
      .update({ status: "sending", delivery_attempt_id: attemptId, last_sent_at: claimStarted, updated_by: "cron" })
      .eq("id", candidate.id)
      .eq("workspace_id", candidate.workspace_id)
      .eq("status", "scheduled")
      .eq("updated_at", candidate.updated_at)
      .eq("scheduled_for", candidate.scheduled_for)
      .lte("scheduled_for", nowIso)
      .select("id, workspace_id, subject, audience, geo_filter, editor_html, editor_css, plain_text")
      .maybeSingle();

    if (claimError) {
      failures++;
      logError(claimError, { campaignId: candidate.id, attemptId, workspaceId: candidate.workspace_id, scope: "process.claim" });
      continue;
    }
    if (!claimed) continue;
    processed++;
    try {
      // Use only the row returned by the successful conditional claim.
      const result = await sendCampaignBlast({
        workspaceId: claimed.workspace_id, subject: claimed.subject,
        message: claimed.plain_text || "Newsletter update.",
        messageHtml: claimed.editor_html ?? "", messageCss: claimed.editor_css ?? "",
        audience: claimed.audience ?? "confirmed", geoFilter: parseGeoFilter(claimed.geo_filter),
        campaignId: claimed.id, attemptId, baseUrl,
      });
      sent += result.sentCount;
      const { data: synced, error: syncError } = await supabase.from("campaigns").update({
        ...campaignOutcome(result),
        last_sent_at: claimStarted,
        updated_by: "cron",
      }).eq("id", claimed.id).eq("workspace_id", claimed.workspace_id)
        .eq("status", "sending").eq("delivery_attempt_id", attemptId).select("id").maybeSingle();
      if (syncError || !synced) {
        failures++;
        logError(syncError ?? new Error("Campaign outcome not persisted"), { campaignId: claimed.id, attemptId, scope: "process.sync" });
      }
    } catch (err) {
      failures++;
      logError(err, { campaignId: claimed.id, workspaceId: claimed.workspace_id, attemptId });
      // Do not reset an uncertain delivery to scheduled/draft.
      const { error: holdError } = await supabase.from("campaigns").update({
        last_error: "Delivery interrupted; reconciliation required",
        updated_by: "cron",
      }).eq("id", claimed.id).eq("workspace_id", claimed.workspace_id)
        .eq("status", "sending").eq("delivery_attempt_id", attemptId);
      if (holdError) logError(holdError, { campaignId: claimed.id, attemptId, scope: "process.hold" });
    }
  }
  return NextResponse.json({ ok: failures === 0, processed, sent, failures }, { status: failures ? 500 : 200 });
}

export const POST = processScheduledCampaigns;
export const GET = processScheduledCampaigns;
