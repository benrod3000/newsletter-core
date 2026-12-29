type Location = { city?: string | null; region?: string | null; country?: string | null }

// Use recorded labels only. A city is neither a coordinate nor permission to send.
export function recentCities(rows: Location[], expected: number | null) {
  if (expected == null || rows.length !== expected) return null;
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
  const top = [...places.values()].filter(place => place.count >= 2)
    .sort((a,b) => b.count - a.count || a.label.localeCompare(b.label, "en")).slice(0,3);
  return top.length ? { labeled, top } : null;
}
