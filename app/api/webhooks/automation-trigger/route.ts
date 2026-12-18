import { NextResponse } from "next/server";

// This legacy endpoint never implemented actual action execution. Do not accept
// or log external event payloads while custom automation execution is paused.
export async function POST() {
  return NextResponse.json(
    { error: "Custom automation webhooks are paused.", execution_status: "paused" },
    { status: 410, headers: { "Cache-Control": "no-store" } }
  );
}
