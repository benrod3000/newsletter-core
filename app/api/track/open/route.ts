import { NextRequest, NextResponse } from "next/server";
import { getSupabaseClient } from "@/lib/supabase";
import { rateLimit } from "@/lib/rate-limit";
import { getClientIp } from "@/lib/client-ip";
import { isUuid } from "@/lib/route-params";
import { isSubmissionId, verifyTracking } from "@/lib/tracking-signature";
import { trackingRecipient } from "@/lib/tracking-recipient";

const TRANSPARENT_GIF = Buffer.from(
  "R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==",
  "base64"
);

function pixel() {
  return new NextResponse(TRANSPARENT_GIF, {
    headers: { "Content-Type": "image/gif", "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0", Pragma: "no-cache" },
  });
}

export async function GET(req: NextRequest) {
  const params = req.nextUrl.searchParams;
  const campaignId = params.get("c");
  const subscriberId = params.get("s");
  const submission = params.get("f");
  if (submission !== null) {
    if (campaignId !== null || !isSubmissionId(submission) || !subscriberId || !isUuid(subscriberId) ||
        !verifyTracking(params.get("sig"), "form-open", submission, subscriberId)) return pixel();
    try {
      const limit = await rateLimit("track-open:" + getClientIp(req), 100, 100, "closed");
      if (limit.allowed) {
        const { error } = await getSupabaseClient().rpc("record_form_email_signal", {
          p_submission: submission, p_subscriber: subscriberId, p_kind: "open",
        });
        if (error) console.error("[track/open] Form signal unavailable");
      }
    } catch {
      console.error("[track/open] Form signal unavailable");
    }
    return pixel();
  }
  if (!campaignId || !subscriberId || !isUuid(campaignId) || !isUuid(subscriberId)
    || !verifyTracking(params.get("sig"), "campaign-open", campaignId, subscriberId)) return pixel();

  try {
    const limit = await rateLimit("track-open:" + getClientIp(req), 100, 100, "closed");
    if (!limit.allowed) return pixel();
    const db = getSupabaseClient();
    const recipient = await trackingRecipient(db, subscriberId, campaignId);
    if (!recipient) return pixel();

    const { count, error: lookupError } = await db.from("campaign_events")
      .select("id", { count: "exact", head: true })
      .eq("campaign_id", campaignId)
      .eq("subscriber_id", subscriberId)
      .eq("workspace_id", recipient.workspace_id)
      .eq("event_type", "open");
    if (lookupError || count !== 0) return pixel();
    const { error } = await db.from("campaign_events").insert({
      campaign_id: campaignId,
      subscriber_id: subscriberId,
      workspace_id: recipient.workspace_id,
      email: recipient.email,
      event_type: "open",
    });
    if (error) console.error("[track/open] Event write failed");
  } catch {
    console.error("[track/open] Event recording failed");
  }
  return pixel();
}
