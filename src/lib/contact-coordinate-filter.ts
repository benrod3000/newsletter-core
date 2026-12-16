export type CoordinateFilter = "all" | "ip_estimate" | "browser_reported" | "unknown" | "missing";

export function parseCoordinateFilter(params: URLSearchParams): CoordinateFilter {
  const values = params.getAll("coordinate_source");
  if (!values.length) return "all";
  if (values.length !== 1 || !["all", "ip_estimate", "browser_reported", "unknown", "missing"].includes(values[0])) {
    throw new Error("Invalid location source");
  }
  return values[0] as CoordinateFilter;
}

export function matchesCoordinateFilter(row: { latitude?: number | null; longitude?: number | null; coordinate_source?: string | null }, source: CoordinateFilter): boolean {
  if (source === "all") return true;
  const located = typeof row.latitude === "number" && Number.isFinite(row.latitude) && Math.abs(row.latitude) <= 90 &&
    typeof row.longitude === "number" && Number.isFinite(row.longitude) && Math.abs(row.longitude) <= 180;
  if (source === "missing") return !located;
  if (!located) return false;
  return source === "unknown" ? row.coordinate_source == null : row.coordinate_source === source;
}

/** Apply identical predicates to standard contact and embedded membership queries. */
export function applyCoordinateFilter<Q extends { eq: (column: string, value: string) => Q; is: (column: string, value: null) => Q; gte: (column: string, value: number) => Q; lte: (column: string, value: number) => Q; or: (filters: string, options?: { referencedTable?: string }) => Q }>(
  query: Q, source: CoordinateFilter, relation?: string
): Q {
  if (source === "all") return query;
  const col = (name: string) => relation ? relation + "." + name : name;
  if (source === "missing") return query.or("latitude.is.null,longitude.is.null,latitude.lt.-90,latitude.gt.90,longitude.lt.-180,longitude.gt.180", relation ? { referencedTable: relation } : undefined);
  const located = query.gte(col("latitude"), -90).lte(col("latitude"), 90).gte(col("longitude"), -180).lte(col("longitude"), 180);
  return source === "unknown" ? located.is(col("coordinate_source"), null) : located.eq(col("coordinate_source"), source);
}
