import { fetchAllRows, PaginationCapExceeded } from "./paginate";
import { getSupabaseClient } from "./supabase";

export const CAPTURE_ROW_LIMIT = 10000;
export const CAPTURE_CONTACT_LIMIT = 2000;
type Submission = { id:string; subscriber_id:string|null; location_source:string|null; latitude:number|null; longitude:number|null };
type Contact = {id:string; latitude:number|null;longitude:number|null};
type Source = "ip_estimate" | "browser_reported" | "disabled" | "unavailable" | "unknown";
function validPoint(r:{latitude:number|null;longitude:number|null}) {
  return typeof r.latitude==="number" && Number.isFinite(r.latitude) && Math.abs(r.latitude)<=90 &&
    typeof r.longitude==="number" && Number.isFinite(r.longitude) && Math.abs(r.longitude)<=180;
}
export function summarizeCapture(rows: Submission[], contacts: Contact[], eligible: ReadonlySet<string>) {
  const sources:Record<Source,number>={ip_estimate:0,browser_reported:0,disabled:0,unavailable:0,unknown:0};
  const ids = new Set(rows.flatMap(r=>r.subscriber_id?[r.subscriber_id]:[]));
  const current = new Map(contacts.filter(c=>ids.has(c.id)).map(c=>[c.id,c]));
  for(const r of rows) {
    const source=r.location_source;
    sources[source==="ip_estimate"||source==="browser_reported"||source==="disabled"||source==="unavailable"?source:"unknown"]++;
  }
  return {
    submission_rows:rows.length,
    unlinked_submission_rows:rows.filter(r=>!r.subscriber_id||!current.has(r.subscriber_id)).length,
    distinct_linked_contacts:current.size,
    current_email_eligible:[...current.keys()].filter(id=>eligible.has(id)).length,
    current_contacts_with_coordinates:[...current.values()].filter(validPoint).length,
    submission_coordinate_pairs:rows.filter(validPoint).length,
    location_sources:sources,
  };
}

/** Aggregate only. Caller has checked current workspace membership and widget ownership.
 * No raw IP, email, message, user agent, referrer or network snapshot is selected.
 * Current linked contacts and canonical eligibility are read in bounded ID batches.
 */
export async function captureIntelligence(workspaceId:string, widgetId:string, start:string, end:string) {
  const db=getSupabaseClient();
  const rows=await fetchAllRows<Submission>(async(after,size)=>{
    let q=db.from("widget_submissions").select("id,subscriber_id,location_source,latitude,longitude")
      .eq("workspace_id",workspaceId).eq("widget_id",widgetId).gte("created_at",start).lt("created_at",end)
      .order("id").limit(size);
    if(after!==null) q=q.gt("id",String(after));
    const {data,error}=await q;
    return {data,error};
  },{hardCap:CAPTURE_ROW_LIMIT});
  const ids=[...new Set(rows.flatMap(r=>r.subscriber_id?[r.subscriber_id]:[]))];
  if(ids.length>CAPTURE_CONTACT_LIMIT) throw new PaginationCapExceeded(CAPTURE_CONTACT_LIMIT);
  const contacts:Contact[]=[];
  const eligible=new Set<string>();
  // 100 UUIDs per query avoids long URLs. At most four simultaneous requests.
  const chunks=Array.from({length:Math.ceil(ids.length/100)},(_,i)=>ids.slice(i*100,(i+1)*100));
  for(let i=0;i<chunks.length;i+=2) {
    const batches=await Promise.all(chunks.slice(i,i+2).map(async batch=>{
      const [current,audience]=await Promise.all([
        db.from("subscribers").select("id,latitude,longitude").eq("workspace_id",workspaceId).in("id",batch),
        db.rpc("campaign_audience",{p_workspace:workspaceId,p_audience:"confirmed",p_channel:"email"}).select("subscriber_id").in("subscriber_id",batch)
      ]);
      if(current.error||audience.error||!current.data||!audience.data) throw new Error("Linked contact evidence unavailable");
      return {contacts:current.data,eligible:audience.data};
    }));
    for(const batch of batches) {
      contacts.push(...batch.contacts);
      for(const row of batch.eligible) eligible.add(row.subscriber_id);
    }
  }
  return summarizeCapture(rows,contacts,eligible);
}
