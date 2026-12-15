/** Count the union, never the sum, of overlapping geographic audiences. */
export async function countDistinctRecipients<T>(
  areas: readonly T[],
  fetchIds: (area: T) => Promise<readonly string[]>,
  cap = 50_000,
): Promise<number> {
  const ids = new Set<string>();
  let scanned = 0;
  for (const area of areas) {
    for (const id of await fetchIds(area)) {
      scanned++;
      if (scanned > cap) throw new Error("Geographic audience exceeds preview limit");
      ids.add(id);
    }
  }
  return ids.size;
}
