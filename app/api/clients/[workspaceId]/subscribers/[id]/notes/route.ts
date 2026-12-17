import { NextResponse } from "next/server";
import { withWorkspace } from "@/lib/with-workspace";
import { isUuid } from "@/lib/route-params";
import { logError } from "@/lib/logger";
import type { SupabaseClient } from "@supabase/supabase-js";
import { ACTIVITY_WINDOW_DAYS, recordedActivityTags } from "@/lib/automations/smart-tags";

/**
 * Confirm a subscriber belongs to the caller's workspace.
 *
 * Historically this was load-bearing: subscriber_notes and subscriber_tags were
 * keyed only by subscriber_id, so reading or writing them without this check
 * crossed workspaces. Both tables now carry workspace_id and are covered by a
 * policy, so the scoped client cannot reach another tenant regardless. The check
 * stays because it is what turns a foreign id into an honest 404 rather than an
 * empty result.
 */
async function subscriberBelongsToWorkspace(
  db: SupabaseClient,
  id: string,
  workspaceId: string
): Promise<boolean> {
  const { data } = await db
    .from("subscribers")
    .select("id")
    .eq("id", id)
    .eq("workspace_id", workspaceId)
    .maybeSingle();
  return !!data;
}

export const GET = withWorkspace<{ workspaceId: string; id: string }>(
  async ({ ctx, db, params }) => {
    const { id } = params;

    if (!isUuid(id)) {
      return NextResponse.json({ error: "Invalid subscriber ID" }, { status: 422 });
    }

    const { data: contact, error: contactError } = await db.from("subscribers")
      .select("id, consent_analytics_tracking").eq("id", id).eq("workspace_id", ctx.workspaceId).maybeSingle();
    if (contactError) return NextResponse.json({ error: "Could not load contact" }, { status: 500 });
    if (!contact) return NextResponse.json({ error: "Subscriber not found" }, { status: 404 });

    const [notesRes, tagsRes] = await Promise.all([
      db.from("subscriber_notes").select("*").eq("subscriber_id", id).eq("workspace_id", ctx.workspaceId).order("created_at", { ascending: false }),
      db.from("subscriber_tags").select("tag").eq("subscriber_id", id).eq("workspace_id", ctx.workspaceId),
    ]);
    if (notesRes.error || tagsRes.error) {
      logError(notesRes.error ?? tagsRes.error, { route: "clients.subscribers.notes.get", workspaceId: ctx.workspaceId, subscriberId: id });
      return NextResponse.json({ error: "Could not load notes and saved tags" }, { status: 500 });
    }

    // No background scan, no automatic writes, no identity inference.
    // Only display current permitted tracking evidence; count failures are unknown.
    const asOf = new Date();
    const since = new Date(asOf.getTime() - ACTIVITY_WINDOW_DAYS * 86_400_000).toISOString();
    let activityTags: string[] | null = null;
    let activityStatus = "not_available";
    if (contact.consent_analytics_tracking === true) {
      const counts = await Promise.all(["open", "click"].map(event => db.from("campaign_events")
        .select("id", { count: "exact", head: true })
        .eq("workspace_id", ctx.workspaceId).eq("subscriber_id", id).eq("event_type", event)
        .gte("occurred_at", since).lte("occurred_at", asOf.toISOString())));
      if (counts.some(result => result.error)) {
        logError(counts.find(result => result.error)?.error, { route: "clients.subscribers.activity", workspaceId: ctx.workspaceId });
      } else {
        activityTags = recordedActivityTags(counts[0].count, counts[1].count);
        if (activityTags !== null) activityStatus = "available";
      }
    }
    return NextResponse.json({
      notes: notesRes.data ?? [],
      tags: (tagsRes.data ?? []).map((t) => t.tag),
      saved_tag_provenance: "unclassified",
      recorded_activity: { status: activityStatus, tags: activityTags, window_days: ACTIVITY_WINDOW_DAYS, as_of: asOf.toISOString() },
    }, { headers: { "Cache-Control": "private, no-store" } });
  }
);

export const POST = withWorkspace<{ workspaceId: string; id: string }>(
  async ({ req, ctx, db, params }) => {
    const { id } = params;

    if (!isUuid(id)) {
      return NextResponse.json({ error: "Invalid subscriber ID" }, { status: 422 });
    }

    const { note, tag } = await req.json().catch(() => ({ note: null, tag: null }));

    if (!(await subscriberBelongsToWorkspace(db, id, ctx.workspaceId))) {
      return NextResponse.json({ error: "Subscriber not found" }, { status: 404 });
    }

    if (typeof note === "string" && note.trim()) {
      const { data, error } = await db
        .from("subscriber_notes")
        // created_by records who wrote it. The column is nullable and set to
        // null if that person is later removed, because a note stays useful
        // without its author.
        .insert({
          subscriber_id: id,
          workspace_id: ctx.workspaceId,
          note: note.trim(),
          created_by: ctx.userId,
        })
        .select()
        .single();

      if (error) {
        logError(error, {
          route: "clients.subscribers.notes.post",
          workspaceId: ctx.workspaceId,
          subscriberId: id,
        });
        return NextResponse.json({ error: "Failed to add note" }, { status: 500 });
      }
      return NextResponse.json({ note: data }, { status: 201 });
    }

    if (typeof tag === "string" && tag.trim()) {
      const { error } = await db
        .from("subscriber_tags")
        .insert({ subscriber_id: id, workspace_id: ctx.workspaceId, tag: tag.trim().toLowerCase() });

      if (error) {
        logError(error, {
          route: "clients.subscribers.notes.post",
          workspaceId: ctx.workspaceId,
          subscriberId: id,
        });
        return NextResponse.json({ error: "Failed to add tag" }, { status: 500 });
      }
      return NextResponse.json({ ok: true }, { status: 201 });
    }

    return NextResponse.json({ error: "note or tag required" }, { status: 400 });
  },
  { minRole: "editor" }
);
