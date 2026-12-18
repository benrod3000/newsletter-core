import { NextRequest, NextResponse } from "next/server";
import { getAdminContextFromHeaders } from "@/lib/admin-context";

// Until cleanup has a reviewed retention/suppression policy and an atomic,
// race-safe delete contract, neither an old client nor the admin UI may run it.
// A preview is not a reservation and must not imply permission to delete.
export async function POST(req: NextRequest) {
  const admin = getAdminContextFromHeaders(req.headers);
  if (!admin) return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  if (admin.role !== "owner") return NextResponse.json({ error: "Owner only." }, { status: 403 });
  return NextResponse.json({
    error: "List cleanup is paused. Existing contacts and suppression history are preserved.",
  }, { status: 410 });
}
