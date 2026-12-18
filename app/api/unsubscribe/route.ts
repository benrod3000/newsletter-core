import { NextRequest, NextResponse } from "next/server";
import { getSupabaseClient } from "@/lib/supabase";
import { logError } from "@/lib/logger";

/**
 * An explicit opt-out must persist even when the contact was suppressed before.
 * Never delete an unsubscribe record or infer successful withdrawal from token
 * existence. The unique token scopes both conditional writes.
 *
 * A first suppression records its timestamp. For existing timestamps the second
 * update intentionally leaves that column alone (including on repeated requests).
 * Explicit unsubscribe takes priority over the earlier suppression reason so it
 * remains recognizable as an opt-out. Provider event history is not modified.
 */
async function unsubscribeByToken(token: string): Promise<boolean> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(token)) return false;
  const supabase = getSupabaseClient();
  const withdrawal = {
    suppressed: true,
    suppressed_reason: "unsubscribe",
    consent_email_marketing: false,
    consent_analytics_tracking: false,
  };

  // Mutually exclusive timestamp predicates keep the first recorded suppression
  // time even if a provider event or another unsubscribe wins the row lock.
  const first = await supabase
    .from("subscribers")
    .update({ ...withdrawal, suppressed_at: new Date().toISOString() })
    .eq("unsubscribe_token", token)
    .is("suppressed_at", null)
    .select("id");
  if (first.error || !Array.isArray(first.data)) {
    logError(first.error ?? new Error("Missing unsubscribe update result"), { route: "unsubscribe" });
    throw new Error("Could not record unsubscribe");
  }
  if (first.data.length === 1) return true;
  if (first.data.length > 1) throw new Error("Unexpected unsubscribe update count");

  const alreadyTimed = await supabase
    .from("subscribers")
    .update(withdrawal)
    .eq("unsubscribe_token", token)
    .not("suppressed_at", "is", null)
    .select("id");
  if (alreadyTimed.error || !Array.isArray(alreadyTimed.data)) {
    logError(alreadyTimed.error ?? new Error("Missing unsubscribe update result"), { route: "unsubscribe.recheck" });
    throw new Error("Could not record unsubscribe");
  }
  if (alreadyTimed.data.length > 1) throw new Error("Unexpected unsubscribe update count");
  return alreadyTimed.data.length === 1;
}

// One-click unsubscribe per RFC 8058 / Gmail+Yahoo requirement.
// Email clients POST to this URL with no body - token is in the query string.
export async function POST(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const queryToken = searchParams.get("token");

  // One-click path: token in query string (List-Unsubscribe-Post header)
  if (queryToken) {
    try {
      const removed = await unsubscribeByToken(queryToken.trim());
      return new NextResponse(null, { status: removed ? 200 : 404 });
    } catch (err) {
      logError(err, { route: "unsubscribe.one-click" });
      return new NextResponse(null, { status: 500 });
    }
  }

  // Legacy path: token in JSON body (used by the unsubscribe page form)
  try {
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return NextResponse.json({ error: "Invalid request." }, { status: 400 });
    }

    if (body.action === "disable_tracking") {
      if (typeof body.tracking_token !== "string" || body.token !== undefined) return NextResponse.json({ error: "Invalid request." }, { status: 400 });
      const token = body.tracking_token.trim();
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(token)) {
        return NextResponse.json({ error: "Invalid link." }, { status: 400 });
      }
      const { data, error } = await getSupabaseClient().from("subscribers")
        .update({ consent_analytics_tracking: false })
        .eq("unsubscribe_token", token)
        .select("id");
      if (error || !Array.isArray(data) || data.length > 1) throw new Error("Tracking withdrawal failed");
      if (data.length !== 1) return NextResponse.json({ error: "Invalid link." }, { status: 404 });
      return NextResponse.json({ tracking_disabled: true });
    }
    if (body.action !== undefined || typeof body.token !== "string" || body.tracking_token !== undefined) return NextResponse.json({ error: "Invalid action." }, { status: 400 });
    const removed = await unsubscribeByToken(body.token.trim());
    return NextResponse.json({ ok: true, removed }, { status: 200 });
  } catch (err) {
    logError(err, { route: "unsubscribe" });
    return NextResponse.json({ error: "Internal server error." }, { status: 500 });
  }
}
