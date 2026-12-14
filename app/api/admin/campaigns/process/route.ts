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
  const dueQuery = supabase
    .from("campaigns")
    .select("id, workspace_id, subject, audience, geo_filter, editor_html, editor_css, plain_text")
    .eq("status", "scheduled")
    .lte("scheduled_for", nowIso);
  const { data: dueCampaigns, error: dueError } = await dueQuery;
  if (dueError) return NextResponse.json({ error: `Failed to load scheduled campaigns: ${dueError.message}` }, { status: 500 });
  if (!dueCampaigns || dueCampaigns.length === 0) return NextResponse.json({ ok: true, processed: 0, sent: 0 });
  let sent = 0;
  for (const campaign of dueCampaigns) {
    // Claim the campaign before sending anything.
    //
    // This ran once a day, so two invocations could never overlap and the
    // select-then-send was safe by accident. It now runs every five minutes,
    // and a send that outlives its interval would otherwise be picked up again
    // by the next run while the first was still draining - enqueueCampaignJob
    // has no per-campaign guard, so that means a second job over the same
    // audience and a duplicate delivery to everyone on it.
    //
    // The update is the lock: whichever run's statement lands first moves the
    // row out of 'scheduled', and the other matches nothing and skips.
    const claimStarted = new Date().toISOString();
    const attemptId = randomUUID();
    const { data: claimed, error: claimError } = await supabase
      .from("campaigns")
      .update({ status: "sending", delivery_attempt_id: attemptId, last_sent_at: claimStarted, updated_by: "cron" })
      .eq("id", campaign.id)
      .eq("status", "scheduled")
      .select("id")
      .maybeSingle();

    if (claimError) {
      logError(claimError, { campaignId: campaign.id, attemptId, workspaceId: campaign.workspace_id, scope: "process.claim" });
      continue;
    }
    if (!claimed) continue; // Another run got there first.

    try {
      const result = await sendCampaignBlast({
        workspaceId: campaign.workspace_id, subject: campaign.subject,
        message: campaign.plain_text || "Newsletter update.",
        messageHtml: campaign.editor_html ?? "", messageCss: campaign.editor_css ?? "",
        audience: campaign.audience ?? "confirmed", geoFilter: parseGeoFilter(campaign.geo_filter),
        campaignId: campaign.id, baseUrl,
      });
      sent += result.sentCount;
      // A drain that ran out of time leaves recipients pending; the recovery
      // cron finishes it. Marking the campaign "sent" here would report a
      // partial send as a complete one.
      const outcome = campaignOutcome(result);
      await supabase.from("campaigns").update({
        ...outcome,
        last_sent_at: claimStarted,
        updated_by: "cron",
      }).eq("id", campaign.id).eq("status", "sending").eq("delivery_attempt_id", attemptId);
    } catch (err) {
      logError(err, { campaignId: campaign.id, workspaceId: campaign.workspace_id })
      // Put it back to 'scheduled', not just record the error. The claim above
      // moved it to 'sending', and the due query only selects 'scheduled' - so
      // leaving it there would strand the campaign permanently on a failure it
      // used to recover from on the next run.
      //
      // sendCampaignBlast only throws before any mail moves (sending limit,
      // unresolvable provider, enqueue failure), so a retry cannot duplicate a
      // delivery. It does mean a workspace with a broken provider retries every
      // five minutes instead of daily; last_error records why each time.
      await supabase.from("campaigns").update({
        status: "sending",
        last_error: err instanceof Error ? err.message : "Send failed",
        updated_by: "cron",
      }).eq("id", campaign.id).eq("status", "sending").eq("delivery_attempt_id", attemptId);
    }
  }
  return NextResponse.json({ ok: true, processed: dueCampaigns.length, sent });
}

export const POST = processScheduledCampaigns;
export const GET = processScheduledCampaigns;
