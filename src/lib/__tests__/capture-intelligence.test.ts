import {describe,it,expect,vi} from "vitest";
import {summarizeCapture} from "../capture-intelligence";
vi.mock("../supabase",()=>({getSupabaseClient:vi.fn()}));
const row=(id:string,subscriber_id:string|null,location_source:string|null,latitude:number|null=null,longitude:number|null=null)=>({id,subscriber_id,location_source,latitude,longitude});
describe("capture evidence",()=>{
  it("keeps submission rows distinct from currently linked contacts and canonical eligibility",()=>{
    const rows=[row("1","a","ip_estimate",0,0),row("2","a","browser_reported",33,-117),row("3","b","disabled"),row("4",null,null),row("5","gone","unavailable"),row("6","b","future",91,0)];
    const contacts=[{id:"a",latitude:0,longitude:0},{id:"b",latitude:null,longitude:null},{id:"other",latitude:0,longitude:0}];
    expect(summarizeCapture(rows,contacts,new Set(["a","other"]))).toEqual({
      submission_rows:6,unlinked_submission_rows:2,distinct_linked_contacts:2,current_email_eligible:1,
      current_contacts_with_coordinates:1,submission_coordinate_pairs:2,
      location_sources:{ip_estimate:1,browser_reported:1,disabled:1,unavailable:1,unknown:2}
    });
  });
  it("returns measured zero for an empty result",()=>{
    expect(summarizeCapture([],[],new Set())).toMatchObject({submission_rows:0,distinct_linked_contacts:0,current_email_eligible:0,submission_coordinate_pairs:0});
  });
});
