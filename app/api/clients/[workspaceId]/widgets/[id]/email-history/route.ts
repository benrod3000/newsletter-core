import { NextResponse } from "next/server";
import { withWorkspace } from "@/lib/with-workspace";
import { getSupabaseClient } from "@/lib/supabase";
import { isUuid } from "@/lib/route-params";

const headers = { "Cache-Control": "private, no-store" };

// Bounded, on-demand contact detail. Do not return a detached address, private
// fields, or records that now belong to a different email or workspace.
export const GET = withWorkspace<{ workspaceId: string; id: string }>(
  async ({ ctx, db, params }) => {
    if (!isUuid(params.id)) return NextResponse.json({ error: "Invalid form." }, { status: 400, headers });
    const workspace = ctx.workspaceId;
    try {
      const { data: form } = await db.from("widgets").select("id")
        .eq("workspace_id", workspace).eq("id", params.id).eq("type", "lead_magnet")
        .maybeSingle().throwOnError();
      if (!form) return NextResponse.json({ error: "Form not found." }, { status: 404, headers });
      const { data: rows } = await getSupabaseClient().from("widget_submissions")
        .select("id,created_at,subscriber_id,email,email_status,email_status_at,email_measurement,email_first_open_at,email_first_click_at")
        .eq("workspace_id", workspace).eq("widget_id", form.id).not("subscriber_id", "is", null)
        .order("created_at", { ascending: false, nullsFirst: false }).order("id", { ascending: false })
        .limit(10).throwOnError();
      const ids = rows.flatMap(row => row.subscriber_id ? [row.subscriber_id] : []);
      if (!ids.length) return NextResponse.json({ submissions: [] }, { headers });
      const { data: contacts } = await db.from("subscribers").select("id,email")
        .eq("workspace_id", workspace).in("id", ids).throwOnError();
      const current = new Map(contacts.map(contact => [contact.id, contact.email]));
      const submissions = rows.flatMap(({ subscriber_id, ...row }) =>
        subscriber_id && current.get(subscriber_id) === row.email ? [row] : []);
      return NextResponse.json({ submissions }, { headers });
    } catch {
      return NextResponse.json({ error: "Email history unavailable." }, { status: 503, headers });
    }
  },
  { minRole: "editor" }
);
