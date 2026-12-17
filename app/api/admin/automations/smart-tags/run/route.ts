import { NextRequest, NextResponse } from "next/server";
import { requireCronSecret } from "@/lib/cron-auth";

// Legacy cron endpoint remains authenticated and inert during rollout.
export async function GET(req: NextRequest) {
  const auth = requireCronSecret(req);
  if (auth) return auth;
  return NextResponse.json({ disabled: true, workspaces: 0, tagged: 0, evaluated: 0, failures: [] });
}
