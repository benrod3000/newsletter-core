import { NextResponse } from "next/server";
import { withWorkspace } from "@/lib/with-workspace";

// Retained for older clients; explicitly refuse obsolete classification writes.
export const POST = withWorkspace(async () => NextResponse.json({
  error: "Automatic saved tags are retired. Recorded activity is refreshed when a contact is opened.",
}, { status: 410 }), { minRole: "editor" });
