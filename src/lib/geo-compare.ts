import { getSupabaseClient } from "./supabase";
import { fetchAllRows, PaginationCapExceeded } from "./paginate";
import { matchesCoordinateFilter, type CoordinateFilter } from "./contact-coordinate-filter";
import type { GeoArea } from "./geo-areas";

export const MAX_COMPARE_AREAS = 5;
export const MAX_COMPARE_SCAN = 50_000;
type Membership = { matched: readonly string[]; eligible: readonly string[]; scanned?: number };

export async function compareMemberships(areas: readonly GeoArea[], load: (area: GeoArea, remaining: number) => Promise<Membership>) {
  if (!areas.length || areas.length > MAX_COMPARE_AREAS) throw new RangeError("Choose one to five areas");
  const matched = new Set<string>();
  const frequency = new Map<string, number>();
  let scanned = 0;
  const results = [];
  for (const area of areas) {
    const rows = await load(area, MAX_COMPARE_SCAN - scanned);
    scanned += rows.scanned ?? rows.matched.length + rows.eligible.length;
    if (scanned > MAX_COMPARE_SCAN) throw new PaginationCapExceeded(MAX_COMPARE_SCAN);
    const local = new Set(rows.matched);
    const eligible = new Set(rows.eligible.filter(id => local.has(id)));
    for (const id of local) matched.add(id);
    for (const id of eligible) frequency.set(id, (frequency.get(id) ?? 0) + 1);
    results.push({ matched: local.size, email_eligible: eligible.size });
  }
  const memberships = [...frequency.values()];
  return { areas: results, unique_matched: matched.size, unique_email_eligible: frequency.size,
    overlapping_email_eligible: memberships.filter(n => n > 1).length,
    repeated_email_matches: memberships.reduce((sum, n) => sum + n - 1, 0) };
}

/** The existing geographic and canonical confirmed-email RPCs supply membership.
 * Only projected IDs and location evidence are read. No contact rows leave the API.
 * Reads are sequential, bounded and may reflect concurrent updates; never promise
 * a frozen audience or use this preview as authorization to send.
 */
export async function compareWorkspaceAreas(workspaceId: string, areas: GeoArea[], source: CoordinateFilter) {
  const db = getSupabaseClient();
  return compareMemberships(areas, async (area, remaining) => {
    const rows = await fetchAllRows<{id:string; latitude:number|null;longitude:number|null;coordinate_source:string|null}>(async (afterId, pageSize) => {
      let query = db.rpc("nearby_subscribers", {p_workspace_id:workspaceId,center_lat:area.lat,center_lng:area.lng,radius_km:area.radiusKm})
        .select("id,latitude,longitude,coordinate_source").order("id",{ascending:true}).limit(pageSize);
      if (afterId !== null) query = query.gt("id",String(afterId));
      const {data,error} = await query;
      return {data,error};
    }, {hardCap:remaining});
    // Charge all read rows, even if the source filter excludes them.
    const ids = rows.filter(row => matchesCoordinateFilter(row,source)).map(row => row.id);
    if (!ids.length) return {matched:[],eligible:[], scanned:rows.length};
    const eligible = await fetchAllRows<{id:string}>(async(afterId,pageSize)=>{
      let query=db.rpc("campaign_audience",{p_workspace:workspaceId,p_audience:"confirmed",p_channel:"email",p_center_lat:area.lat,p_center_lng:area.lng,p_radius_km:area.radiusKm})
        .select("subscriber_id").order("subscriber_id",{ascending:true}).limit(pageSize);
      if(afterId!==null) query=query.gt("subscriber_id",String(afterId));
      const {data,error}=await query;
      return {data:data?.map(row=>({id:row.subscriber_id}))??null,error};
    },{hardCap:remaining-rows.length});
    return {matched:ids,eligible:eligible.map(row=>row.id),scanned:rows.length+eligible.length};
  });
}
