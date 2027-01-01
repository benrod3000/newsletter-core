import { fetchAllRows } from "@/lib/paginate";
import { NextResponse } from "next/server";
import { withWorkspace } from "@/lib/with-workspace";
import { isUuid } from "@/lib/route-params";
import { logError } from "@/lib/logger";
import { getSupabaseClient } from "@/lib/supabase";
import { SUBJECT_FIELDS, EVENT_FIELDS, NOTE_FIELDS, SUBMISSION_FIELDS, exportedNetworkGeography, EXPORT_NOTICE } from "@/lib/privacy-export";

export const GET = withWorkspace<{ workspaceId: string; subscriberId: string }>(
  async ({ ctx, db, params }) => {
    const { subscriberId } = params;

    if (!isUuid(subscriberId)) {
      return NextResponse.json({ error: "Invalid subscriber ID" }, { status: 422 });
    }

    // Establish ownership first. Previously the child queries ran in the same
    // Promise.all as the ownership check - their results were gated by the 404
    // below, so nothing leaked, but the queries executed regardless and the
    // safety depended entirely on the ordering of a later branch.
    const { data: subscriber, error: subError } = await db
      .from("subscribers")
      .select(SUBJECT_FIELDS)
      .eq("id", subscriberId)
      .eq("workspace_id", ctx.workspaceId)
      .maybeSingle();

    if (subError) {
      logError(subError, {
        route: "clients.gdpr.export",
        workspaceId: ctx.workspaceId,
        subscriberId,
      });
      return NextResponse.json({ error: "Export failed" }, { status: 500 });
    }
    if (!subscriber) {
      return NextResponse.json({ error: "Subscriber not found" }, { status: 404 });
    }

    // Walk each category using its unique primary key. Never silently truncate.
    try {
      const [events, tags, notes, memberships, submissions] = await Promise.all([
        fetchAllRows((after, size) => {
          let q = db.from("campaign_events").select(EVENT_FIELDS).eq("workspace_id", ctx.workspaceId).eq("subscriber_id", subscriberId).order("id").limit(size);
          if (after !== null) q = q.gt("id", String(after));
          return q;
        }, { hardCap: 10000 }),
        fetchAllRows((after, size) => {
          let q = db.from("subscriber_tags").select("id, tag, created_at").eq("workspace_id", ctx.workspaceId).eq("subscriber_id", subscriberId).order("id").limit(size);
          if (after !== null) q = q.gt("id", Number(after));
          return q;
        }, { hardCap: 10000 }),
        fetchAllRows((after, size) => {
          let q = db.from("subscriber_notes").select(NOTE_FIELDS).eq("workspace_id", ctx.workspaceId).eq("subscriber_id", subscriberId).order("id").limit(size);
          if (after !== null) q = q.gt("id", String(after));
          return q;
        }, { hardCap: 10000 }),
        fetchAllRows((after, size) => {
          let q = db.from("subscriber_list_memberships").select("id, list_id").eq("workspace_id", ctx.workspaceId).eq("subscriber_id", subscriberId).order("id").limit(size);
          if (after !== null) q = q.gt("id", Number(after));
          return q;
        }, { hardCap: 10000 }),
        // Raw submission data is restricted to the owner-authorized export.
        // Service-role read must retain both explicit workspace and contact filters.
        fetchAllRows((after, size) => {
          let q = getSupabaseClient().from("widget_submissions").select(SUBMISSION_FIELDS).eq("workspace_id", ctx.workspaceId).eq("subscriber_id", subscriberId).order("id").limit(size);
          if (after !== null) q = q.gt("id", String(after));
          return q;
        }, { hardCap: 10000 }),
      ]);
      const result = {
        exported_at: new Date().toISOString(),
        subscriber,
        campaigns: events.sort((a, b) => a.occurred_at.localeCompare(b.occurred_at)),
        tags: tags.map(({ tag, created_at }) => ({ tag, created_at })),
        notes,
        capture_form_submissions: submissions.map(({ ip_context, ...row }) => ({ ...row, ip_context: exportedNetworkGeography(ip_context) })),
        export_scope: { ...EXPORT_NOTICE, linked_records_only: true },
        list_memberships: memberships.map(({ list_id }) => ({ list_id })),
        potentially_truncated: [],
      };
      const json = JSON.stringify(result);
      if (new TextEncoder().encode(json).length > 3500000) {
        return NextResponse.json({ error: "Export exceeds synchronous download limit; contact support for a complete export" }, { status: 413 });
      }
      return new NextResponse(json, { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
    } catch (error) {
      logError(error, { route: "clients.gdpr.export", workspaceId: ctx.workspaceId, subscriberId });
      return NextResponse.json({ error: "Export failed; no partial export returned" }, { status: 500 });
    }
  },
  { minRole: "owner" }
);
