import { NextRequest, NextResponse } from "next/server";
import { getSupabaseClient } from "@/lib/supabase";
import { logWarn } from "@/lib/logger";
import crypto from "crypto";
import { sendGridEventId } from "@/lib/email/provider-event-id";

interface SendGridEvent {
  email: string;
  timestamp: number;
  event: string;
  sg_message_id?: string;
  sg_event_id?: string;
  campaign_id?: string;
  subscriber_id?: string;
  reason?: string;
  type?: string;
  url?: string;
}

interface ResolvedSubscriber {
  id: string;
  workspace_id: string;
}

/** Explicit identifiers must agree; never fall back across workspaces. */
async function resolveSubscriber(
  supabase: ReturnType<typeof getSupabaseClient>,
  event: SendGridEvent,
  email: string
): Promise<ResolvedSubscriber | null> {
  let workspaceId: string | undefined;
  if (event.campaign_id) {
    const { data, error } = await supabase.from("campaigns")
      .select("workspace_id").eq("id", event.campaign_id).maybeSingle();
    if (error) throw error;
    if (!data?.workspace_id) return null;
    workspaceId = data.workspace_id;
  }
  // Address-only events have no trusted tenant context.
  if (!workspaceId && !event.subscriber_id) return null;
  let query = supabase.from("subscribers").select("id, workspace_id").eq("email", email);
  if (workspaceId) query = query.eq("workspace_id", workspaceId);
  if (event.subscriber_id) query = query.eq("id", event.subscriber_id);
  const { data, error } = await query.maybeSingle<ResolvedSubscriber>();
  if (error) throw error;
  return data;
}

export async function POST(req: NextRequest) {
  // Auth via header (preferred) or query param (legacy).
  // Configure SendGrid webhook to send header: x-webhook-secret: YOUR_SECRET
  const expectedSecret = process.env.SENDGRID_WEBHOOK_SECRET;
  if (!expectedSecret) {
    return NextResponse.json({ error: "Webhook not configured." }, { status: 500 });
  }

  const headerSecret = req.headers.get("x-webhook-secret");
  const { searchParams } = new URL(req.url);
  const querySecret = searchParams.get("secret");
  const providedSecret = headerSecret || querySecret;

  const provided = Buffer.from(providedSecret ?? "");
  const expected = Buffer.from(expectedSecret);
  if (provided.length !== expected.length || !crypto.timingSafeEqual(provided, expected)) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }

  const body = await req.json().catch(() => null);
  if (!Array.isArray(body)) {
    return NextResponse.json({ error: "Invalid payload." }, { status: 400 });
  }

  const supabase = getSupabaseClient();
  const events = body as SendGridEvent[];
  let processed = 0;

  let skipped = 0;
  try {
    for (const event of events) {
      if (!event || typeof event.email !== "string" ||
          !["bounce", "spamreport", "unsubscribe"].includes(event.event)) { skipped++; continue; }
      const email = event.email.toLowerCase().trim();
      const timestamp = event.timestamp * 1000;
      if (!email || typeof event.timestamp !== "number" || !Number.isFinite(timestamp) ||
          timestamp <= 0 || timestamp > Date.now() + 300000 ||
          (event.campaign_id != null && (typeof event.campaign_id !== "string" || !event.campaign_id)) ||
          (event.subscriber_id != null && (typeof event.subscriber_id !== "string" || !event.subscriber_id))) { skipped++; continue; }
      const subscriber = await resolveSubscriber(supabase, event, email);
      if (!subscriber) {
        logWarn("sendgrid-webhook: unattributable event skipped", { event: event.event, hasCampaignId: Boolean(event.campaign_id), hasSubscriberId: Boolean(event.subscriber_id) });
        skipped++;
        continue;
      }
      const occurredAt = new Date(timestamp).toISOString();
      const reason = event.event === "spamreport" ? "complaint" : event.event;
      const { error: suppressionError } = await supabase.from("subscribers")
        .update({ suppressed: true, suppressed_reason: reason, suppressed_at: occurredAt })
        .eq("id", subscriber.id)
        .eq("workspace_id", subscriber.workspace_id)
        .eq("email", email)
        .eq("suppressed", false);
      if (suppressionError) throw suppressionError;
      if (event.campaign_id) {
        const { error: eventError } = await supabase.from("campaign_events").upsert({
          id: sendGridEventId({ workspaceId: subscriber.workspace_id, campaignId: event.campaign_id, subscriberId: subscriber.id, eventType: reason, occurredAt, providerEventId: typeof event.sg_event_id === "string" ? event.sg_event_id : undefined, messageId: typeof event.sg_message_id === "string" ? event.sg_message_id : undefined }),
          channel: "email",
          campaign_id: event.campaign_id,
          subscriber_id: subscriber.id,
          workspace_id: subscriber.workspace_id,
          email,
          event_type: reason,
          metadata: { reason: event.reason ?? null, type: event.type ?? null },
          occurred_at: occurredAt,
        }, { onConflict: "id", ignoreDuplicates: true });
        if (eventError) throw eventError;
      }
      processed++;
    }
  } catch {
    logWarn("sendgrid-webhook: processing failed; retry required", { processed, skipped });
    return NextResponse.json({ error: "Event processing failed." }, { status: 503 });
  }

  return NextResponse.json({ ok: true, processed, skipped });
}
