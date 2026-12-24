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
  action: "export" | "delete";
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
  if (error) {
    console.error("Failed to log GDPR audit event", {
      action,
      subscriberId,
      error: error.message,
    });
  }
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
  const subscriberQuery = supabase.from("subscribers").select(SUBJECT_FIELDS).eq("id", id).single();

  const { data: subscriber, error: subscriberError } = await subscriberQuery;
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

  await logGdprAuditEvent({
    req,
    action: "export",
    subscriberId: subscriber.id,
    subscriberEmail: subscriber.email,
    clientId: subscriber.workspace_id,
    adminUsername: admin.username,
    adminRole: admin.role,
  });

  return new NextResponse(json, { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
}

export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const admin = getAdminContextFromHeaders(req.headers);
  if (!admin) return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  if (admin.role !== "owner" && !admin.clientId) {
    return NextResponse.json({ error: "Workspace scope required." }, { status: 403 });
  }
  if (admin.role === "viewer") return NextResponse.json({ error: "Forbidden." }, { status: 403 });

  const { id } = await params;
  if (!isUuid(id)) {
    return NextResponse.json({ error: "Invalid subscriber ID." }, { status: 422 });
  }

  const supabase = getSupabaseClient();
  let subscriberQuery = supabase
    .from("subscribers")
    .select("id, email, workspace_id")
    .eq("id", id)
    .single();

  if (admin.role !== "owner" && admin.clientId) {
    subscriberQuery = supabase
      .from("subscribers")
      .select("id, email, workspace_id")
      .eq("id", id)
      .eq("workspace_id", admin.clientId)
      .single();
  }

  const { data: subscriber, error: subscriberError } = await subscriberQuery;
  if (subscriberError || !subscriber || !subscriber.workspace_id) {
    return NextResponse.json({ error: "Subscriber not found." }, { status: 404 });
  }

  const { error: eventUpdateError } = await supabase
    .from("campaign_events")
    .update({
      email: "deleted@redacted.local",
      url: null,
      metadata: {
        gdpr_erased: true,
        gdpr_erased_at: new Date().toISOString(),
        gdpr_erased_by: admin.username,
      },
    })
    .eq("subscriber_id", id)
    .eq("workspace_id", subscriber.workspace_id);

  if (eventUpdateError) {
    return NextResponse.json({ error: `Failed to sanitize subscriber events: ${eventUpdateError.message}` }, { status: 500 });
  }

  const { data: removed, error: deleteError } = await supabase
    .from("subscribers")
    .delete()
    .eq("id", id)
    .eq("workspace_id", subscriber.workspace_id)
    .select("id");

  if (deleteError) {
    return NextResponse.json({ error: `Failed to delete subscriber: ${deleteError.message}` }, { status: 500 });
  }

  if (!removed?.length) {
    return NextResponse.json({ error: "Subscriber changed or no longer exists." }, { status: 409 });
  }

  await logGdprAuditEvent({
    req,
    action: "delete",
    subscriberId: subscriber.id,
    subscriberEmail: null,
    clientId: subscriber.workspace_id,
    adminUsername: admin.username,
    adminRole: admin.role,
  });

  return NextResponse.json({ ok: true, deletedSubscriberId: id });
}