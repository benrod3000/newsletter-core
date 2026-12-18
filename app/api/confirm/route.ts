import { NextRequest, NextResponse } from "next/server";
import { getSupabaseClient } from "@/lib/supabase";
import { isUuid } from "@/lib/route-params";
import { getClientIp } from "@/lib/client-ip";
import { rateLimit } from "@/lib/rate-limit";

const headers = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
};

type Status = "ok" | "already" | "invalid" | "inactive" | "error" | "rate_limited";

function result(req: NextRequest, status: Status) {
  return NextResponse.redirect(new URL("/confirmed?status=" + status, req.url), { status: 303, headers });
}

// Link previews only see a review page. No application analytics or external resources.
export async function GET(req: NextRequest) {
  const token = req.nextUrl.searchParams.get("token");
  if (!token || !isUuid(token)) return result(req, "invalid");
  return new NextResponse(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Confirm subscription | Veloce</title>
    <style>body{font:16px system-ui;color:#fafafa;background:#0d0d0d;margin:0;min-height:100vh;display:grid;place-items:center}main{width:min(30rem,85vw)}button{font:inherit;font-weight:600;background:#f5e642;color:#111;border:0;padding:14px 20px;cursor:pointer}p{line-height:1.6;color:#d4d4d8}</style></head>
    <body><main><h1>Confirm your subscription</h1><p>Choose Confirm only if you requested this newsletter.</p>
    <form method="post" action="/api/confirm"><input type="hidden" name="token" value="${token}"><button type="submit">Confirm subscription</button></form>
    </main></body></html>`,
    { headers: { ...headers, "Content-Type": "text/html; charset=utf-8" } },
  );
}

export async function POST(req: NextRequest) {
  let token: FormDataEntryValue | null;
  try {
    if (!req.headers.get("content-type")?.startsWith("application/x-www-form-urlencoded")) return result(req, "invalid");
    token = (await req.formData()).get("token");
  } catch {
    return result(req, "invalid");
  }
  if (typeof token !== "string" || !isUuid(token)) return result(req, "invalid");

  try {
    const limit = await rateLimit("confirm:" + getClientIp(req), 10, 10 / 60, "closed");
    if (!limit.allowed) return result(req, "rate_limited");
    const db = getSupabaseClient();
    const { data, error } = await db.from("subscribers")
      .update({ confirmed: true })
      .eq("confirmation_token", token)
      .eq("confirmed", false)
      .eq("suppressed", false)
      .eq("consent_email_marketing", true)
      .select("id");
    if (error || !Array.isArray(data) || data.length > 1) return result(req, "error");
    if (data.length === 1) return result(req, "ok");

    const { data: current, error: lookupError } = await db.from("subscribers")
      .select("confirmed,suppressed,consent_email_marketing")
      .eq("confirmation_token", token)
      .maybeSingle();
    if (lookupError) return result(req, "error");
    if (!current) return result(req, "invalid");
    if (current.suppressed !== false || current.consent_email_marketing !== true) return result(req, "inactive");
    return result(req, current.confirmed === true ? "already" : "error");
  } catch {
    return result(req, "error");
  }
}
