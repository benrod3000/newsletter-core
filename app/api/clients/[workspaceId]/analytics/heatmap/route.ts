import { NextResponse } from "next/server";
import { withWorkspace } from "@/lib/with-workspace";
import { fetchAllRows } from "@/lib/paginate";
import { logError } from "@/lib/logger";

export const GET = withWorkspace<{ workspaceId: string }>(
  async ({ req, db, params }) => {
    const { workspaceId } = params;

  const url = new URL(req.url);
  // Scope to the same window as the rest of the analytics page. Previously this
  // was always all-time, so changing the period selector silently did nothing.
  const daysParam = parseInt(url.searchParams.get("days") || "", 10);
  const windowDays = Number.isFinite(daysParam) ? Math.min(Math.max(daysParam, 1), 90) : 0;
  const since = windowDays > 0 ? new Date(Date.now() - windowDays * 86400000).toISOString() : null;

  const metric = url.searchParams.get("metric") ?? "open";
  if (metric !== "open" && metric !== "click") return NextResponse.json({ error: "Invalid metric" }, { status: 400 });
  const zone = url.searchParams.get("timeZone");
  let clock: Intl.DateTimeFormat | undefined;
  try {
    if (zone) clock = new Intl.DateTimeFormat("en-US", { timeZone: zone, hour: "2-digit", hourCycle: "h23", weekday: "short", year: "numeric", month: "2-digit", day: "2-digit" });
  } catch {
    return NextResponse.json({ error: "Invalid time zone" }, { status: 400 });
  }

  // Buckets were computed in the server's timezone (UTC on Vercel), so "best
  // hour to send" was wrong for everyone outside UTC. The client passes its
  // offset (Date#getTimezoneOffset: minutes to add to local to reach UTC).
  const tzRaw = parseInt(url.searchParams.get("tzOffset") || "", 10);
  const tzOffsetMin = Number.isFinite(tzRaw) ? Math.min(Math.max(tzRaw, -840), 840) : 0;

  // Scoped to this workspace by RLS - see withWorkspace/db-token.
    const supabase = db;

  try {
    // Queried by workspace_id directly rather than by collecting campaign ids
    // and filtering on those. The old shape had three separate truncations
    // stacked on top of each other, none of which produced an error:
    //
    //   campaigns   limit=100    events from a workspace's 101st campaign
    //                            onward were simply absent
    //   events      limit=10000  PostgREST caps a response at 1,000 rows
    //                            regardless, so each batch was short
    //   accumulator 20,000 cap   silently truncated whatever survived
    //
    // A busy workspace therefore got a heatmap built from a fraction of its
    // opens and no indication that "best hour to send" was computed from a
    // sample. campaign_events.workspace_id is NOT NULL, so none of it was needed.
    let events: { occurred_at: string }[];
    try {
      events = await fetchAllRows<{ id: string; occurred_at: string }>((afterId, pageSize) => {
        let q = supabase
          .from("campaign_events")
          .select("id, occurred_at")
          .eq("workspace_id", workspaceId)
          .eq("event_type", metric)
          .eq("channel", "email")
          .order("id", { ascending: true })
          .limit(pageSize);
        if (since) q = q.gte("occurred_at", since);
        if (afterId) q = q.gt("id", afterId);
        return q;
      });
    } catch (err) {
      logError(err, { route: "clients.analytics.heatmap", workspaceId });
      return NextResponse.json({ error: "Failed to load heatmap" }, { status: 500 });
    }

    const summary = {
      metric, totalEvents: events.length,
      ...(metric === "open" ? { totalOpens: events.length } : { totalClicks: events.length }),
      windowDays: windowDays || null, timeZone: clock?.resolvedOptions().timeZone ?? null,
      tzOffsetMinutes: clock ? null : tzOffsetMin,
    };
    if (events.length === 0) {
      return NextResponse.json({ hours: [], days: [], matrix: [], ...summary, bestHour: -1, bestDay: -1 });
    }


    // Build hour-of-day counts (24 hours), day-of-week counts (7 days), and a
    // day x hour matrix so the client can filter one axis by a selection on
    // the other (e.g. "day-of-week breakdown for 3pm opens only").
    const hours = new Array(24).fill(0);
    const days = new Array(7).fill(0);
    const matrix = Array.from({ length: 7 }, () => new Array(24).fill(0));

    // A repeated clock hour at the end of daylight saving still belongs to one date.
    const dates = Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => new Set<string>()));
    for (const e of events) {
      const d = new Date(e.occurred_at);
      if (!Number.isFinite(d.getTime())) throw new Error("Invalid event time");
      let hour: number;
      let day: number;
      let localDate: string;
      if (clock) {
        const parts = clock.formatToParts(d);
        localDate = parts.filter(p => p.type === "year" || p.type === "month" || p.type === "day")
          .map(p => p.value).join("-");
        hour = Number(parts.find(p => p.type === "hour")?.value);
        day = ["Sun","Mon","Tue","Wed","Thu","Fri","Sat"].indexOf(parts.find(p => p.type === "weekday")?.value ?? "");
      } else {
        d.setTime(d.getTime() - tzOffsetMin * 60000);
        hour = d.getUTCHours();
        day = d.getUTCDay();
        localDate = d.toISOString().slice(0, 10);
      }
      hours[hour]++;
      days[day]++;
      matrix[day][hour]++;
      dates[day][hour].add(localDate);
    }

    const maxHour = Math.max(...hours, 1);
    const maxDay = Math.max(...days, 1);

    return NextResponse.json({
      hours: hours.map((count, hour) => ({ hour, count, pct: Math.round((count / maxHour) * 100) })),
      days: days.map((count, day) => ({ day, count, pct: Math.round((count / maxDay) * 100) })),
      // cells[i].counts[hour] = opens on day i at that hour. Kept flat rather than
      // nested per-hour objects since the client only needs raw counts to re-derive
      // percentages against whatever subset it's currently viewing.
      matrix: matrix.map((counts, day) => ({ day, counts, activeDates: dates[day].map(set => set.size) })),
      ...summary,
      bestHour: hours.indexOf(Math.max(...hours)),
      bestDay: days.indexOf(Math.max(...days)),
    });
  } catch (e) {
    logError(e, { route: "clients.analytics.heatmap", workspaceId });
    return NextResponse.json({ error: "Failed to load heatmap" }, { status: 500 });
  }
},
  { minRole: "viewer" }
);
