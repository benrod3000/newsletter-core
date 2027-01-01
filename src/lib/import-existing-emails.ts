import { getSupabaseClient } from "@/lib/supabase";

// Both importers trim and lowercase before writing. Exact matches (including
// concurrent CSV inserts) remain protected by the workspace/email unique key.
// Read only possible exceptions, including non-ASCII and whitespace, and
// normalize them the same way as the CSV. Never transfer consent or edit rows.
export async function legacyImportMatches(workspaceId: string, incoming: Set<string>) {
  const db = getSupabaseClient();
  const matches = new Set<string>();
  let cursor: string | undefined;
  while (matches.size < incoming.size) {
    let query = db.from("subscribers").select("id,email")
      .eq("workspace_id", workspaceId)
      .filter("email", "match", "[A-Z]|[^!-~]")
      .order("id").limit(500);
    if (cursor) query = query.gt("id", cursor);
    const { data, error } = await query;
    if (error || !data) return null;
    if (!data.length) break;
    for (const row of data) {
      const key = row.email?.toLowerCase().trim();
      if (key && incoming.has(key)) matches.add(key);
    }
    // Continue even after a short page, as the REST row cap can vary.
    const last = data[data.length - 1].id;
    if (!last || last === cursor) return null;
    cursor = last;
  }
  return matches;
}
