import { fetchAllRows } from "@/lib/paginate";
import { NextRequest, NextResponse } from "next/server";
import { isUuid } from "@/lib/route-params";
import { getSupabaseClient } from "@/lib/supabase";
import { getAdminContextFromHeaders } from "@/lib/admin-context";
import { SUBJECT_FIELDS, EVENT_FIELDS, EXPORT_NOTICE } from "@/lib/privacy-export";

async function logGdprAuditEvent({
  req,
  action,
  subscriberId,
  subscriberEmail,
  clientId,
  adminUsername,
  adminRole,
}: {
  req: NextRequest;
  action: "export";
  subscriberId: string;
  subscriberEmail: string | null;
  clientId: string | null;
  adminUsername: string;
  adminRole: string;
}) {
  const supabase = getSupabaseClient();
  const { error } = await supabase.from("gdpr_audit_events").insert({
    action,
    subscriber_id: subscriberId,
    subscriber_email: subscriberEmail,
    workspace_id: clientId,
    admin_username: adminUsername,
    admin_role: adminRole,
    metadata: {
      user_agent: req.headers.get("user-agent"),
      x_forwarded_for: req.headers.get("x-forwarded-for"),
      x_real_ip: req.headers.get("x-real-ip"),
    },
  });
  return !error;
}

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const admin = getAdminContextFromHeaders(req.headers);
  if (!admin) return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  if (admin.role !== "owner") {
    return NextResponse.json({ error: "Forbidden." }, { status: 403 });
  }

  const { id } = await params;
  if (!isUuid(id)) {
    return NextResponse.json({ error: "Invalid subscriber ID." }, { status: 422 });
  }

  const supabase = getSupabaseClient();
  let subscriberQuery = supabase.from("subscribers").select(SUBJECT_FIELDS).eq("id", id);
  if (admin.clientId) subscriberQuery = subscriberQuery.eq("workspace_id", admin.clientId);

  const { data: subscriber, error: subscriberError } = await subscriberQuery.single();
  if (subscriberError || !subscriber || !subscriber.workspace_id) {
    return NextResponse.json({ error: "Subscriber not found." }, { status: 404 });
  }

  const workspaceId = subscriber.workspace_id;
  const events = await fetchAllRows((after, size) => {
    let q = supabase.from("campaign_events").select(EVENT_FIELDS)
      .eq("subscriber_id", id).eq("workspace_id", workspaceId).order("id").limit(size);
    if (after !== null) q = q.gt("id", String(after));
    return q;
  }, { hardCap: 10000 }).catch(error => {
    console.error("Failed to load subscriber events", { subscriberId: id, error });
    return null;
  });
  if (!events) {
    return NextResponse.json({ error: "Export failed; no partial export returned" }, { status: 500 });
  }
  const json = JSON.stringify({
    exportedAt: new Date().toISOString(),
    subscriber,
    events: events.sort((a, b) => b.occurred_at.localeCompare(a.occurred_at)),
    export_scope: { ...EXPORT_NOTICE, legacy_subscriber_and_events_only: true },
  });
  if (new TextEncoder().encode(json).length > 3500000) {
    return NextResponse.json({ error: "Export exceeds synchronous download limit; contact support for a complete export" }, { status: 413 });
  }

  const recorded = await logGdprAuditEvent({
    req,
    action: "export",
    subscriberId: subscriber.id,
    subscriberEmail: subscriber.email,
    clientId: subscriber.workspace_id,
    adminUsername: admin.username,
    adminRole: admin.role,
  }).catch(() => false);
  if (!recorded) {
    console.error("Admin subscriber export blocked because audit storage did not confirm the write");
    return NextResponse.json(
      { error: "Could not confirm the export audit record. No file was returned." },
      { status: 503, headers: { "Cache-Control": "no-store" } }
    );
  }

  return new NextResponse(json, { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
}

export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const admin = getAdminContextFromHeaders(req.headers);
  if (!admin) return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  if (admin.role !== "owner") return NextResponse.json({ error: "Forbidden." }, { status: 403 });

  const { id } = await params;
  if (!isUuid(id)) {
    return NextResponse.json({ error: "Invalid subscriber ID." }, { status: 422 });
  }

  // The production erasure transaction and retention policy are not approved.
  // An authenticated request (or a consented contact) is not enough to safely
  // erase history. Do not look up the contact, redact events, or record success.
  // Return the same result for every well-formed ID, including foreign IDs.
  return NextResponse.json({
    error: "Permanent erasure requires a verified privacy request and operator review. No records were changed.",
    code: "ERASURE_REVIEW_REQUIRED",
  }, { status: 409, headers: { "Cache-Control": "no-store" } });
}
