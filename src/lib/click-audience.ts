export type Click = { id: string | number; subscriber_id: string | null; email: string | null };
type Contact = { id: string; email: string | null };
const normalize = (email: string | null) => email?.trim().toLowerCase() || "";

export async function reviewClicks(clicks: Click[], eligible: (ids: string[]) => Promise<Contact[]>, members?: Map<string,string>) {
  const addresses = new Map<string, Set<string>>();
  let unlinked = 0;
  for (const click of clicks) {
    const id = click.subscriber_id;
    if (!id) { unlinked++; continue; }
    const emails = addresses.get(id) ?? new Set<string>();
    emails.add(normalize(click.email));
    addresses.set(id, emails);
  }
  const ids = [...addresses.keys()];
  if (ids.length > 5000) throw new Error("Review limit exceeded");
  const matches = new Set<string>();
  for (let i = 0; i < ids.length; i += 100) {
    const batch = ids.slice(i, i + 100);
    for (const row of await eligible(batch)) {
      const email = normalize(row.email);
      const recorded = addresses.get(row.id);
      if (batch.includes(row.id) && email && recorded?.size === 1 && recorded.has(email)) { matches.add(row.id); members?.set(row.id, email); }
    }
  }
  return { events: clicks.length, unlinked_events: unlinked, linked_ids: ids.length, matched: matches.size };
}
