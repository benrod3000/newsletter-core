import { NextRequest, NextResponse } from "next/server";
import { getSupabaseClient } from "@/lib/supabase";
import { rateLimit } from "@/lib/rate-limit";
import { getClientIp } from "@/lib/client-ip";
import { isUuid } from "@/lib/route-params";
import { isSubmissionId, trackedDestination, verifyTracking } from "@/lib/tracking-signature";
import { trackingRecipient } from "@/lib/tracking-recipient";

export async function GET(req: NextRequest) {
  const params = req.nextUrl.searchParams;
  const campaignId = params.get("c");
  const subscriberId = params.get("s");
  const destination = trackedDestination(params.get("u"));
  if (!destination) return new NextResponse("Invalid link", { status: 400 });

  // Old links still navigate, but never create events.
  const redirect = () => NextResponse.redirect(destination, {
    status: 302, headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
  });
  const lead = params.get("kind") === "lead_magnet";
  const title = lead ? params.get("title") : null;
  const signature = params.get("sig");
  if (!subscriberId || !isUuid(subscriberId)) return redirect();
  const submission = params.get("f");
  if (submission !== null) {
    if (!lead || campaignId !== null || !isSubmissionId(submission) ||
        !verifyTracking(signature, "form-download", submission, subscriberId, destination, title)) return redirect();
  } else if (lead) {
    if (campaignId !== null || !verifyTracking(signature, "lead-magnet", null, subscriberId, destination, title)) return redirect();
  } else if (!campaignId || !isUuid(campaignId) ||
      !verifyTracking(signature, "campaign-click", campaignId, subscriberId, destination)) return redirect();

  try {
    const limit = await rateLimit("track-click:" + getClientIp(req), 50, 50, "closed");
    if (!limit.allowed) return redirect();
    const db = getSupabaseClient();
    if (submission) {
      const { data, error } = await db.rpc("record_form_email_signal", {
        p_submission: submission, p_subscriber: subscriberId, p_kind: "click",
      });
      if (error) console.error("[track/click] Form signal unavailable");
      // One-time permission never creates a general subscriber activity event.
      if (error || data !== "contact_v1") return redirect();
    }
    const recipient = await trackingRecipient(db, subscriberId, campaignId);
    if (!recipient) return redirect();

    const { error } = await db.from("campaign_events").insert({
      campaign_id: campaignId,
      subscriber_id: subscriberId,
      workspace_id: recipient.workspace_id,
      email: recipient.email,
      event_type: "click",
      url: destination,
      metadata: { tracking_kind: lead ? "lead_magnet" : null, lead_title: title },
    });
    if (error) console.error("[track/click] Event write failed");
  } catch {
    console.error("[track/click] Event recording failed");
  }
  return redirect();
}
