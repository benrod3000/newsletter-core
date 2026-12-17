import { describe, expect, it, vi } from "vitest";
import { compareMemberships, MAX_COMPARE_SCAN } from "../geo-compare";
vi.mock("../supabase",()=>({getSupabaseClient:vi.fn()}));
const areas=[{lat:33,lng:-117,radiusKm:20},{lat:34,lng:-118,radiusKm:20}];
describe("geographic comparison",()=>{
  it("deduplicates the union, separates overlap and excludes eligible IDs outside the matched source",async()=>{
    const load=vi.fn().mockResolvedValueOnce({matched:["a","b","c"],eligible:["a","b","outside"]}).mockResolvedValueOnce({matched:["b","d"],eligible:["b","d"]});
    expect(await compareMemberships(areas,load)).toEqual({areas:[{matched:3,email_eligible:2},{matched:2,email_eligible:2}],unique_matched:4,unique_email_eligible:3,overlapping_email_eligible:1,repeated_email_matches:1});
  });
  it("rejects empty or over-limit selections",async()=>{
    const load=vi.fn();
    await expect(compareMemberships([],load)).rejects.toThrow();
    await expect(compareMemberships(Array(6).fill(areas[0]),load)).rejects.toThrow();
    expect(load).not.toHaveBeenCalled();
  });
  it("counts excluded rows against the scan limit and never returns partial results",async()=>{
    const load=vi.fn().mockResolvedValueOnce({matched:[],eligible:[],scanned:MAX_COMPARE_SCAN}).mockResolvedValueOnce({matched:["a"],eligible:[],scanned:1});
    await expect(compareMemberships(areas,load)).rejects.toThrow();
    expect(load.mock.calls[1][1]).toBe(0);
  });
  it("propagates a failed area rather than reporting zero",async()=>{
    const load=vi.fn().mockResolvedValueOnce({matched:["a"],eligible:["a"]}).mockRejectedValueOnce(new Error("unavailable"));
    await expect(compareMemberships(areas,load)).rejects.toThrow("unavailable");
  });
});
