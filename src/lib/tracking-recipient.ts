import { getSupabaseClient } from "@/lib/supabase";

export async function trackingRecipient(
  db: ReturnType<typeof getSupabaseClient>, subscriberId: string, campaignId: string | null,
) {
  const { data: subscriber, error } = await db.from("subscribers")
    .select("email,workspace_id")
    .eq("id", subscriberId)
    .eq("suppressed", false)
    .eq("consent_analytics_tracking", true)
    .maybeSingle();
  if (error || !subscriber?.email || !subscriber.workspace_id) return null;
  if (campaignId) {
    const { data: campaign, error: campaignError } = await db.from("campaigns")
      .select("id")
      .eq("id", campaignId)
      .eq("workspace_id", subscriber.workspace_id)
      .maybeSingle();
    if (campaignError || !campaign) return null;
  }
  return { email: subscriber.email, workspace_id: subscriber.workspace_id };
}
