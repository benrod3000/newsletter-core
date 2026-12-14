import { NextRequest, NextResponse } from "next/server";
import { getSupabaseClient } from "@/lib/supabase";
import { getClientContextFromJWT } from "@/lib/client-context";
import { generateTOTPSecret, getTOTPUri } from "@/lib/totp";

const headers = { "Cache-Control": "no-store" };

async function readStatus(req: NextRequest) {
  const ctx = getClientContextFromJWT(req);
  if (!ctx) return { response: NextResponse.json({ error: { code: "UNAUTHORIZED", message: "Not authenticated" } }, { status: 401, headers }) };
  const { data, error } = await getSupabaseClient().from("workspace_users")
    .select("totp_enabled").eq("id", ctx.userId).eq("workspace_id", ctx.workspaceId).eq("is_active", true).maybeSingle();
  if (error || !data) return { response: NextResponse.json({ error: { code: "ACCOUNT_UNAVAILABLE", message: "Could not verify account security status" } }, { status: error ? 503 : 401, headers }) };
  return { ctx, enabled: data.totp_enabled };
}

export async function GET(req: NextRequest) {
  const status = await readStatus(req);
  if (status.response) return status.response;
  return NextResponse.json({ enabled: status.enabled }, { headers });
}

export async function POST(req: NextRequest) {
  const status = await readStatus(req);
  if (status.response) return status.response;
  if (status.enabled) return NextResponse.json({ error: { code: "ALREADY_ENABLED", message: "Two-factor authentication is already enabled" } }, { status: 409, headers });
  const secret = generateTOTPSecret();
  return NextResponse.json({ secret, uri: getTOTPUri(secret, status.ctx.email) }, { headers });
}
