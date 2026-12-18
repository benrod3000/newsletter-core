import { NextResponse } from "next/server";
import { withWorkspace } from "@/lib/with-workspace";
import { logError } from "@/lib/logger";

const CORS = { "Access-Control-Allow-Origin": "*", "Cache-Control": "private, no-store" };

export const GET = withWorkspace(async ({ req, ctx, db }) => {
  const url = new URL(req.url);
  const limit = Math.min(parseInt(url.searchParams.get("limit") || "50"), 500);
  const offset = parseInt(url.searchParams.get("offset") || "0");

  const { data, error, count } = await db
    .from("automation_triggers")
    .select("*", { count: "exact" })
    .eq("workspace_id", ctx.workspaceId)
    .order("updated_at", { ascending: false })
    .range(offset, offset + limit - 1);

  if (error) {
    logError(error, { route: "clients.automations.list", workspaceId: ctx.workspaceId });
    return NextResponse.json({ error: "Failed to fetch automations" }, { status: 500, headers: CORS });
  }

  return NextResponse.json(
    { automations: data || [], total: count ?? 0, limit, offset, execution_status: "paused", creation_available: false },
    { status: 200, headers: CORS }
  );
});

// Preserve read-only access to stored definitions, but never arm new triggers
// while the legacy execution path is disabled.
export const POST = withWorkspace(
  async () => NextResponse.json(
    { error: "Custom automation creation is paused.", execution_status: "paused" },
    { status: 410, headers: CORS }
  ),
  { minRole: "editor" }
);
