import { NextResponse } from "next/server";
import { withWorkspace } from "@/lib/with-workspace";
import { isUuid } from "@/lib/route-params";
import { captureIntelligence } from "@/lib/capture-intelligence";
import { PaginationCapExceeded } from "@/lib/paginate";
import { logError } from "@/lib/logger";

const headers={"Cache-Control":"private, no-store"};
export const GET=withWorkspace<{workspaceId:string;id:string}>(async({ctx,db,req,params})=>{
  const values=new URL(req.url).searchParams.getAll("days");
  if(!isUuid(params.id)||values.length>1||(values.length===1&&!/^(7|30|90)$/.test(values[0]))) {
    return NextResponse.json({error:"Choose a valid form and reporting window."},{status:400,headers});
  }
  const days=values.length?Number(values[0]):30;
  const now=new Date(),end=now.toISOString(),start=new Date(now.getTime()-days*86400000).toISOString();
  try {
    const {data:widget,error}=await db.from("widgets").select("id").eq("workspace_id",ctx.workspaceId).eq("id",params.id).maybeSingle();
    if(error) throw new Error("Form lookup unavailable");
    if(!widget) return NextResponse.json({error:"Form not found."},{status:404,headers});
    const evidence=await captureIntelligence(ctx.workspaceId,params.id,start,end);
    return NextResponse.json({widget_id:params.id,period:{days,start,end},...evidence},{headers});
  }catch(error){
    if(error instanceof PaginationCapExceeded) return NextResponse.json({error:"Report exceeds the preview limit. Choose a shorter reporting window."},{status:422,headers});
    logError(error,{route:"clients.widgets.intelligence",workspaceId:ctx.workspaceId});
    return NextResponse.json({error:"Capture intelligence unavailable."},{status:503,headers});
  }
},{minRole:"editor"});
