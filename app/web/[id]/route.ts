import { NextRequest, NextResponse } from "next/server";
import { getSupabaseClient } from "@/lib/supabase";
import { buildHtmlFromEditor, renderTemplate } from "@/lib/campaign-personalization";
import { isUuid } from "@/lib/route-params";
import { sanitizeCampaignHtml, sanitizeCampaignCss } from "@/lib/sanitize-campaign-html";
import { resolveBranding, BRANDING_COLUMNS } from "@/lib/branding";

type WebCampaign = {
  id: string;
  subject: string;
  status: "draft" | "scheduled" | "sent";
  editor_html: string;
  editor_css: string | null;
  workspace_id: string;
};


export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!isUuid(id)) return new NextResponse("Not found", { status: 404 });
  const supabase = getSupabaseClient();

  const { data: campaign } = await supabase
    .from("campaigns")
    .select("id, subject, status, editor_html, editor_css, workspace_id")
    .eq("id", id)
    .maybeSingle<WebCampaign>();

  if (!campaign || campaign.status !== "sent") {
    return new NextResponse("Not found", { status: 404 });
  }

  // Same branding the emailed copy carries, so the web version is recognisably
  // from the same sender rather than the product's default palette.
  const { data: workspace } = await supabase
    .from("clients")
    .select(BRANDING_COLUMNS)
    .eq("id", campaign.workspace_id)
    .maybeSingle();

  // This is the browser-rendered copy of the campaign, so the body is sanitised
  // here even though the emailed copy is not: mail clients do not execute
  // script, a browser does.
  const baseHtml = buildHtmlFromEditor(
    sanitizeCampaignHtml(renderTemplate(campaign.editor_html ?? "", {})),
    sanitizeCampaignCss(campaign.editor_css),
    resolveBranding(workspace),
    true,
  );

  return new NextResponse(baseHtml, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; img-src https: http: data:; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    },
  });
}
