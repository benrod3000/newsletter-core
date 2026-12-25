import { NextResponse } from "next/server";
import { withWorkspace } from "@/lib/with-workspace";
import { logError } from "@/lib/logger";
import { fetchAllRows } from "@/lib/paginate";
import { formConversionRate } from "@/lib/form-conversion";

/**
 * Workspace-scoped recorded form loads and submissions. These are event
 * totals, not unique visitors or an attributed conversion funnel.
 * Optional days=30 (or another integer 1–90); omit for all-time compatibility.
 */
export const GET = withWorkspace(async ({ req, ctx, db }) => {
  const raw = new URL(req.url).searchParams.get("days");
  const days = raw === null ? null : Number(raw);
  if (days !== null && (!Number.isInteger(days) || days < 1 || days > 90)) {
    return NextResponse.json({ error: "days must be an integer from 1 to 90" }, { status: 400 });
  }
  const now = new Date();
  const end = now.toISOString();
  const start = days === null ? null : new Date(now.getTime() - days * 86400000).toISOString();
  try {
    const rows = await fetchAllRows<{ id: string; name: string; slug: string }>((after, size) => {
      let q = db.from("widgets").select("id,name,slug").eq("workspace_id", ctx.workspaceId).order("id").limit(size);
      if (after !== null) q = q.gt("id", String(after));
      return q;
    }, { hardCap: 1000 });
    async function eventCount(widgetId: string, type: "impression" | "submission") {
      let q = db.from("widget_events").select("id", { count: "exact", head: true })
        .eq("workspace_id", ctx.workspaceId).eq("widget_id", widgetId).eq("event_type", type)
        .lt("occurred_at", end);
      if (start) q = q.gte("occurred_at", start);
      const { count, error } = await q;
      if (error || count === null) return null;
      return count;
    }
    const sourceResult = await db.rpc("form_link_counts", {
      p_workspace: ctx.workspaceId, p_start: start, p_end: end,
    });
    const sources = sourceResult.error ? null : sourceResult.data as Record<string, Record<string, { total: number; new: number; existing: number; unknown: number; cities: { name: string; count: number }[] }>> | null;
    const widgets = [];
    // At most eight concurrent count requests, with no raw event row transfer.
    for (let i = 0; i < rows.length; i += 4) {
      widgets.push(...await Promise.all(rows.slice(i, i + 4).map(async row => {
        const [impressions, submissions] = await Promise.all([
          eventCount(row.id, "impression"), eventCount(row.id, "submission"),
        ]);
        const rate = formConversionRate(impressions, submissions);
        const breakdown = sources?.[row.id] ?? {};
        const counts = Object.fromEntries(Object.entries(breakdown).map(([label, value]) => [label, value.total]));
        const linkSources = sources && Object.values(counts).reduce((sum, n) => sum + n, 0) === submissions ? counts : null;
        return { ...row, linkSources, contactBreakdown: linkSources ? breakdown : null, impressions, submissions, conversionRate: rate === null ? null : rate.toFixed(1) + "%", conversionRatePercent: rate };
      })));
    }
    return NextResponse.json({ widgets, period: { days, start, end } });
  } catch (error) {
    logError(error, { route: "clients.widgets.analytics", workspaceId: ctx.workspaceId });
    return NextResponse.json({ error: "Failed to load widget analytics" }, { status: 503 });
  }
});
