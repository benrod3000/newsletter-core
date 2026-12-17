import { NextRequest, NextResponse } from "next/server";
import { requireCronSecret } from "@/lib/cron-auth";

// Retired scheduler. No database, quota, provider or mutation code is reachable.
// Historical configuration and logs remain untouched; reactivation requires a new,
// reviewed delivery and retention contract rather than an environment switch.
export async function GET(req: NextRequest) {
  const auth = requireCronSecret(req);
  if (auth) return auth;
  return NextResponse.json(
    { error: "Legacy automation execution is paused.", execution_status: "paused" },
    { status: 410, headers: { "Cache-Control": "no-store" } }
  );
}

export async function POST(req: NextRequest) {
  return GET(req);
}
