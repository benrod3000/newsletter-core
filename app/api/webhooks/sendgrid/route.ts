import { NextRequest, NextResponse } from "next/server";
import { getSupabaseClient } from "@/lib/supabase";
import { logWarn } from "@/lib/logger";
import crypto from "crypto";
import { verifySendGridSignature } from "@/lib/email/sendgrid-signature";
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
  created_at: string;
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
  let query = supabase.from("subscribers").select("id, workspace_id, created_at").eq("email", email);
  if (workspaceId) query = query.eq("workspace_id", workspaceId);
  if (event.subscriber_id) query = query.eq("id", event.subscriber_id);
  const { data, error } = await query.maybeSingle<ResolvedSubscriber>();
  if (error) throw error;
  return data;
}

export async function POST(req: NextRequest) {
  const publicKey = process.env.SENDGRID_WEBHOOK_PUBLIC_KEY;
  const expectedSecret = process.env.SENDGRID_WEBHOOK_SECRET;
  if (!publicKey && !expectedSecret) {
    return NextResponse.json({ error: "Webhook not configured." }, { status: 500 });
  }
  // Signed mode is fail-closed: no shared-secret fallback once configured.
  if (!publicKey) {
    const provided = Buffer.from(req.headers.get("x-webhook-secret") || new URL(req.url).searchParams.get("secret") || "");
    const expected = Buffer.from(expectedSecret ?? "");
    if (provided.length !== expected.length || !crypto.timingSafeEqual(provided, expected)) {
      return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
    }
  }
  const raw = await req.arrayBuffer().then(bytes => Buffer.from(bytes)).catch(() => null);
  if (!raw) return NextResponse.json({ error: "Invalid payload." }, { status: 400 });
  if (publicKey && !verifySendGridSignature(publicKey, raw,
      req.headers.get("x-twilio-email-event-webhook-timestamp"),
      req.headers.get("x-twilio-email-event-webhook-signature"))) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }
  let body: unknown;
  try { body = JSON.parse(raw.toString("utf8")); } catch { body = null; }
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
      // A campaign and recycled address can resolve to a later signup. The RPC
      // already ignores this for consent, but inserts a receipt before that check.
      const createdAt = Date.parse(subscriber.created_at);
      if (!Number.isFinite(createdAt)) throw new Error("Invalid contact creation time");
      // Postgres keeps microseconds. When Date.parse truncates a later signup
      // into the event's millisecond, it still postdates the RPC's ISO timestamp.
      const hasSubMillisecond = /\.\d{3}\d*[1-9]/.test(subscriber.created_at);
      const predatesContact = Math.trunc(timestamp) < createdAt + (hasSubMillisecond ? 1 : 0);
      if (process.env.SENDGRID_ATOMIC_EVENTS === "true") {
        if (predatesContact) { skipped++; continue; }
        const { data: outcome, error } = await supabase.rpc("process_provider_suppression", {
          p_event_id: sendGridEventId({
            workspaceId: subscriber.workspace_id, campaignId: event.campaign_id ?? "",
            subscriberId: subscriber.id, eventType: reason, occurredAt,
            providerEventId: typeof event.sg_event_id === "string" ? event.sg_event_id : undefined,
            messageId: typeof event.sg_message_id === "string" ? event.sg_message_id : undefined,
          }),
          p_workspace_id: subscriber.workspace_id,
          p_campaign_id: event.campaign_id ?? null,
          p_subscriber_id: subscriber.id,
          p_email: email,
          p_event_type: reason,
          p_occurred_at: occurredAt,
        });
        if (error) throw error;
        if (outcome === "applied") processed++;
        else if (outcome === "duplicate" || outcome === "stale" || outcome === "unattributable") skipped++;
        else throw new Error("Unexpected provider event result");
        continue;
      }
      const { error: suppressionError } = await supabase.from("subscribers")
        .update({ suppressed: true, suppressed_reason: reason, suppressed_at: occurredAt })
        .eq("id", subscriber.id)
        .eq("workspace_id", subscriber.workspace_id)
        .eq("email", email)
        .eq("suppressed", false);
      if (suppressionError) throw suppressionError;
      // Preserve legacy suppression until atomic processing is enabled. Never
      // associate a pre-signup event with this contact in campaign history.
      if (event.campaign_id && !predatesContact) {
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
