export type EngagementEvent = {
  campaign_id: string;
  event_type: string;
  email: string | null;
  subscriber_id: string | null;
  occurred_at: string;
};

export function countCohortEngagement(events: EngagementEvent[], windows: Map<string, { start: number; end: number }>) {
  const unique = new Map<string, Set<string>>();
  for (const event of events) {
    const window = windows.get(event.campaign_id);
    const time = Date.parse(event.occurred_at);
    if (!window || !Number.isFinite(time) || time < window.start || time >= window.end) continue;
    if (event.event_type !== "open" && event.event_type !== "click") continue;
    const who = event.subscriber_id ? `subscriber:${event.subscriber_id}` : event.email?.trim() ? `email:${event.email.trim().toLowerCase()}` : null;
    if (!who) continue;
    const key = `${event.campaign_id}:${event.event_type}`;
    const set = unique.get(key) ?? new Set<string>();
    set.add(who);
    unique.set(key, set);
  }
  return (id: string, type: string) => unique.get(`${id}:${type}`)?.size ?? 0;
}
