import { NextResponse } from "next/server";
import { withWorkspace } from "@/lib/with-workspace";
import { getSupabaseClient } from "@/lib/supabase";
import { logError } from "@/lib/logger";

const headers = { "Cache-Control": "private, no-store" };

export const GET = withWorkspace(async ({ req, ctx }) => {
  const values = req.nextUrl.searchParams.getAll("days");
  if (values.length !== 1 || !["30", "90", "180", "365"].includes(values[0])) {
    return NextResponse.json({ error: "Choose a supported retention window." }, { status: 400, headers });
  }
  const days = Number(values[0]);
  const cutoff = new Date(Date.now() - days * 86400000).toISOString();
  // Sensitive columns are restricted at the database layer. After the owner
  // check, issue only HEAD counts scoped to the authenticated workspace.
  const db = getSupabaseClient();
  const base = () => db.from("widget_submissions")
    .select("id", { count: "exact", head: true })
    .eq("workspace_id", ctx.workspaceId);
  const older = () => base().lt("created_at", cutoff);
  try {
    const [total, detached, network, browser, location, undated] = await Promise.all([
      older(),
      older().is("subscriber_id", null),
      older().or("ip_address.not.is.null,ip_context.not.is.null"),
      older().or("user_agent.not.is.null,referrer.not.is.null"),
      older().or("latitude.not.is.null,longitude.not.is.null,postal_code.not.is.null"),
      base().is("created_at", null),
    ].map(async query => {
      const { error, count } = await query;
      if (error || count == null) throw new Error("Retention count unavailable");
      return count;
    }));
    if (Math.max(detached, network, browser, location) > total) {
      throw new Error("Retention counts changed during preview");
    }
    return NextResponse.json({ days, cutoff, total, detached, network, browser, location, undated }, { headers });
  } catch (error) {
    logError(error, { route: "widgets.retention", workspaceId: ctx.workspaceId });
    return NextResponse.json({ error: "Could not calculate retention counts." }, { status: 503, headers });
  }
}, { minRole: "owner" });
