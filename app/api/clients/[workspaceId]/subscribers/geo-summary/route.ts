import { NextResponse } from "next/server";
import { withWorkspace } from "@/lib/with-workspace";
import { logError } from "@/lib/logger";
import { parseGeoAreas, countSubscribersInAreas, countEmailRecipientsInAreas, fetchGeoClusters, fetchSubscribersInAreas } from "@/lib/geo-areas";

import { parseCoordinateFilter, matchesCoordinateFilter } from "@/lib/contact-coordinate-filter";

/**
 * GET /api/clients/[workspaceId]/subscribers/geo-summary
 *
 * What the radius picker needs to tell the truth, in one request.
 *
 * The picker previously answered both of its questions from the contacts table's
 * current page - fifty rows of 10,312. It plotted those fifty and counted "in
 * range" among them, so dropping a pin on Denver, where 500 contacts live, read
 * "~2 subscribers in range" over a map showing two dots. Both numbers now come
 * from the database.
 *
 * Query params:
 * - areas: lat,lng,radiusMiles;... (or near_lat/near_lng/radius) // optional
 * - precision: cluster rounding in decimal places, default 2 (~1km)
 *
 * Returns: {
 *   clusters: [{ lat, lng, total, active, at_risk, cold }],
 *   plotted: number,   // contacts represented by clusters
 *   inRange: number|null, // exact, null when no areas were given
 * }
 */
export const GET = withWorkspace(async ({ req, ctx, db }) => {
  const url = new URL(req.url);
  let source: ReturnType<typeof parseCoordinateFilter>;
  try { source = parseCoordinateFilter(url.searchParams); } catch { return NextResponse.json({ error: "Invalid location source" }, { status: 400 }); }
  let areas: ReturnType<typeof parseGeoAreas>;
  try {
    areas = parseGeoAreas(url.searchParams);
  } catch {
    return NextResponse.json({ error: "Invalid geographic selection. Check all coordinates and radii." }, { status: 400 });
  }

  const rawPrecision = parseInt(url.searchParams.get("precision") ?? "2", 10);
  const precision = Number.isFinite(rawPrecision) ? Math.min(Math.max(rawPrecision, 0), 6) : 2;

  try {
    /*
     * Both together: the clusters do not depend on the areas, but the picker
     * needs them on the same paint, and two round trips from a debounced slider
     * is twice the chance of the count and the map disagreeing on screen.
     */
    // Use one deduplicated source-matched set for the count and canonical
    // email eligibility. The background clusters/coverage remain workspace-wide.
    const matchedIds = source !== "all" && areas.length > 0
      ? new Set((await fetchSubscribersInAreas(ctx.workspaceId, areas)).filter(row => matchesCoordinateFilter(row, source)).map(row => row.id))
      : undefined;
    const [clusters, inRange, emailEligibleInRange, coverage] = await Promise.all([
      fetchGeoClusters(ctx.workspaceId, { precision }),
      matchedIds ? Promise.resolve(matchedIds.size) : areas.length > 0 ? countSubscribersInAreas(ctx.workspaceId, areas) : Promise.resolve(null),
      areas.length > 0 ? countEmailRecipientsInAreas(ctx.workspaceId, areas, matchedIds).catch(err => {
        logError(err, { route: "clients.subscribers.geo-summary.eligibility", workspaceId: ctx.workspaceId });
        return null;
      }) : Promise.resolve(null),
      (async () => {
        const [total, located] = await Promise.all([
          db.from("subscribers").select("id", { count: "exact", head: true }).eq("workspace_id", ctx.workspaceId),
          db.from("subscribers").select("id", { count: "exact", head: true }).eq("workspace_id", ctx.workspaceId)
            .not("latitude", "is", null).not("longitude", "is", null),
        ]);
        if (total.error || located.error || total.count == null || located.count == null || located.count > total.count) return null;
        return { total: total.count, located: located.count };
      })().catch(() => null),
    ]);

    const plotted = clusters.reduce((sum, c) => sum + (c.total ?? 0), 0);

    return NextResponse.json({ clusters, plotted, inRange, emailEligibleInRange, coverage, coordinate_source: source }, { status: 200 });
  } catch (err) {
    logError(err, {
      route: "clients.subscribers.geo-summary",
      workspaceId: ctx.workspaceId,
      areas: areas.length,
    });
    // Deliberately an error rather than an empty summary: a zero here would draw
    // an empty map and a confident "0 subscribers in range".
    return NextResponse.json({ error: "Failed to build geo summary" }, { status: 500 });
  }
});
