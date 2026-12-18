import type { SupabaseClient } from "@supabase/supabase-js";

// Current permissions only. Never use these counts to rescale historical sends.
export async function currentEmailCoverage(db: SupabaseClient, workspaceId: string) {
  const eligibleQuery = () => db.from("subscribers")
    .select("id", { count: "exact", head: true })
    .eq("workspace_id", workspaceId)
    .eq("confirmed", true)
    .eq("suppressed", false)
    .eq("consent_email_marketing", true)
    .not("email", "is", null)
    .neq("email", "");

  const [all, tracking] = await Promise.allSettled([
    eligibleQuery(),
    eligibleQuery().eq("consent_analytics_tracking", true),
  ]);
  const eligible = all.status === "fulfilled" && !all.value.error ? all.value.count : null;
  const count = tracking.status === "fulfilled" && !tracking.value.error ? tracking.value.count : null;
  // Separate reads may straddle an opt-in or removal. Never show over 100%.
  const permitted = eligible != null && count != null && count <= eligible ? count : null;
  if (eligible == null || permitted == null) console.error("Analytics current permission count unavailable");
  return { eligible, permitted };
}
