type Location = { city?: string | null; region?: string | null; country?: string | null }

// Use recorded labels only. A city is neither a coordinate nor permission to send.
function groupCities(rows: Location[]) {
  const places = new Map<string, { label: string; count: number }>();
  let labeled = 0;
  for (const row of rows) {
    const parts = [row.city, row.region, row.country].map(value =>
      typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "");
    if (!parts[0] || parts.some(value => value.length > 100 || /@|https?:|www\./i.test(value))) continue;
    const key = JSON.stringify(parts).toLowerCase();
    const entry = places.get(key);
    if (entry) entry.count++;
    else places.set(key, { label: parts.filter(Boolean).join(", "), count: 1 });
    labeled++;
  }
  return { places, labeled };
}

export function recentCities(rows: Location[], expected: number | null,
  prior?: { rows: Location[]; expected: number }) {
  if (expected == null || rows.length !== expected) return null;
  const { places, labeled } = groupCities(rows);
  const history = prior && prior.rows.length === prior.expected ? groupCities(prior.rows) : null;
  const top = [...places.entries()].filter(([, place]) => place.count >= 2)
    .sort(([, a], [, b]) => b.count - a.count || a.label.localeCompare(b.label, "en"))
    .slice(0, 3).map(([key, place]) => history
      ? { ...place, previous: history.places.get(key)?.count ?? 0 }
      : place);
  return top.length ? { labeled, top, ...(history && { previous_labeled: history.labeled }) } : null;
}
