import { NextResponse } from "next/server";
import { withWorkspace } from "@/lib/with-workspace";
import { parseGeoAreas } from "@/lib/geo-areas";
import { parseCoordinateFilter } from "@/lib/contact-coordinate-filter";
import { compareWorkspaceAreas, MAX_COMPARE_AREAS } from "@/lib/geo-compare";
import { PaginationCapExceeded } from "@/lib/paginate";
import { logError } from "@/lib/logger";

const headers = {"Cache-Control":"private, no-store"};
export const GET = withWorkspace(async ({req,ctx}) => {
  let areas: ReturnType<typeof parseGeoAreas>;
  let source: ReturnType<typeof parseCoordinateFilter>;
  try {
    const params = new URL(req.url).searchParams;
    areas = parseGeoAreas(params);
    source = parseCoordinateFilter(params);
    if (!areas.length || areas.length > MAX_COMPARE_AREAS || areas.some(a=>a.radiusKm>100*1.609344)) throw new Error("Invalid selection");
  } catch {
    return NextResponse.json({error:"Choose one to five valid areas of up to 100 miles."},{status:400,headers});
  }
  try {
    const comparison=await compareWorkspaceAreas(ctx.workspaceId,areas,source);
    return NextResponse.json({...comparison,coordinate_source:source},{headers});
  } catch(error) {
    if(error instanceof PaginationCapExceeded) return NextResponse.json({error:"Comparison exceeds the preview limit. Use fewer or smaller areas."},{status:422,headers});
    logError(error,{route:"clients.subscribers.geo-compare",workspaceId:ctx.workspaceId});
    return NextResponse.json({error:"Audience comparison unavailable."},{status:503,headers});
  }
},{minRole:"viewer"});
