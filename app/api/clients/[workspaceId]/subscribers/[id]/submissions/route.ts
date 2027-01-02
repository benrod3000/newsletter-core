import { NextResponse } from "next/server";
import { withWorkspace } from "@/lib/with-workspace";
import { isUuid } from "@/lib/route-params";
import { logError } from "@/lib/logger";
import { getSupabaseClient } from "@/lib/supabase";

const headers = { "Cache-Control": "private, no-store" };
const LIMIT = 10;

export const GET = withWorkspace<{ workspaceId: string; id: string }>(
  async ({ ctx, db, params }) => {
    const { id } = params;
    if (!isUuid(id)) {
      return NextResponse.json({ error: "Invalid contact ID" }, { status: 422, headers });
    }
    const { data: contact, error: contactError } = await db
      .from("subscribers").select("id")
      .eq("workspace_id", ctx.workspaceId).eq("id", id).maybeSingle();
    if (contactError) {
      logError(contactError, { route: "contacts.submissions.contact", workspaceId: ctx.workspaceId });
      return NextResponse.json({ error: "Could not load contact" }, { status: 503, headers });
    }
    if (!contact) return NextResponse.json({ error: "Contact not found" }, { status: 404, headers });

    // Separate explicit selections prevent the response for an editor from
    // including the raw IP address. No referrer, user agent, message or email.
    const columns = ctx.role === "owner"
      ? "id,widget_id,created_at,location_source,latitude,longitude,postal_code,email_status,email_status_at,email_measurement,email_first_open_at,email_first_click_at,ip_context,ip_address"
      : "id,widget_id,created_at,location_source,latitude,longitude,postal_code,email_status,email_status_at,email_measurement,email_first_open_at,email_first_click_at,ip_context";
    // Detailed columns are restricted at the database layer. This privileged
    // read follows current membership, role and contact-ownership checks above;
    // both workspace and subscriber filters are mandatory.
    const { data, error } = await getSupabaseClient().from("widget_submissions")
      .select(columns).eq("workspace_id", ctx.workspaceId).eq("subscriber_id", id)
      .order("created_at", { ascending: false, nullsFirst: false })
      .order("id", { ascending: false }).limit(LIMIT + 1);
    if (error || !data) {
      if (error) logError(error, { route: "contacts.submissions", workspaceId: ctx.workspaceId });
      return NextResponse.json({ error: "Submission history unavailable" }, { status: 503, headers });
    }
    return NextResponse.json({
      submissions: data.slice(0, LIMIT),
      has_more: data.length > LIMIT,
      includes_ip: ctx.role === "owner",
    }, { headers });
  },
  { minRole: "editor" }
);
