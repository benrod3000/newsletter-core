import { NextResponse } from "next/server";
import { isUuid } from "@/lib/route-params";
import { withWorkspace } from "@/lib/with-workspace";
import { logError } from "@/lib/logger";
import { audit, AUDIT_ACTIONS } from "@/lib/audit-log";

/**
 * DELETE /api/clients/[workspaceId]/subscribers/[id]
 * Remove a subscriber from the workspace. Requires edit permission.
 *
 * Ordinary deletion must preserve suppressed contacts and their opt-out history.
 * Explicit privacy erasure is a separate operation.
 */
export const DELETE = withWorkspace<{ workspaceId: string; id: string }>(
  async ({ req, ctx, db, params }) => {
    const { id } = params;

    if (!isUuid(id)) {
      return NextResponse.json({ error: "Invalid subscriber ID" }, { status: 422 });
    }

    const { data: subscriber, error: fetchError } = await db
      .from("subscribers")
      .select("id")
      .eq("id", id)
      .eq("workspace_id", ctx.workspaceId)
      .maybeSingle();

    if (fetchError) {
      logError(fetchError, { route: "clients.subscribers.delete", workspaceId: ctx.workspaceId, id });
      return NextResponse.json({ error: "Failed to delete subscriber" }, { status: 500 });
    }
    if (!subscriber) {
      return NextResponse.json({ error: "Subscriber not found" }, { status: 404 });
    }

    const { data: removed, error: deleteError } = await db
      .from("subscribers")
      .delete()
      .eq("consent_email_marketing", true)
      .eq("id", id)
      .eq("workspace_id", ctx.workspaceId)
      .eq("suppressed", false)
      .select("id");

    if (deleteError) {
      logError(deleteError, { route: "clients.subscribers.delete", workspaceId: ctx.workspaceId, id });
      return NextResponse.json({ error: "Failed to delete subscriber" }, { status: 500 });
    }

    if (!removed?.length) {
      return NextResponse.json({ error: "Contact no longer exists or is protected by suppression or missing email consent" }, { status: 409 });
    }

    await audit(req, ctx, AUDIT_ACTIONS.SUBSCRIBER_DELETED, { deleted: 1, ids: [id], source: "single" });

    return NextResponse.json({ ok: true });
  },
  { minRole: "editor" }
);
