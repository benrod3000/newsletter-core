/**
 * Deliverability overview for a workspace.
 *
 * Extracted from the admin route so the admin (Basic Auth) and client (JWT)
 * endpoints share one implementation. The computation only ever needed a
 * workspace id - it was never admin-specific.
 */

import { fetchAllRows } from "@/lib/paginate";
import { getSupabaseClient } from "@/lib/supabase";
import { checkAllDns } from "@/lib/deliverability/dns-checker";
import {
  calculateDnsScore,
  calculateBounceScore,
  calculateComplaintScore,
  calculateOverallScore,
  generateRecommendations,
} from "@/lib/deliverability/scoring";
import type { DeliverabilityOverview } from "@/lib/deliverability/types";

/** Evaluation window for bounce and complaint rates. */
const WINDOW_DAYS = 30;

export type OverviewResult =
  | { ok: true; overview: DeliverabilityOverview }
  | { ok: false; status: number; code: string; message: string };

export async function buildDeliverabilityOverview(
  workspaceId: string
): Promise<OverviewResult> {
  const supabase = getSupabaseClient();

  const { data: client, error: clientErr } = await supabase
    .from("clients")
    .select("email_provider, sender_email")
    .eq("id", workspaceId)
    .maybeSingle();

  if (clientErr || !client) {
    return { ok: false, status: 404, code: "WORKSPACE_NOT_FOUND", message: "Workspace not found" };
  }

  const senderEmail = client.sender_email || "";
  const domain = senderEmail.includes("@") ? senderEmail.split("@")[1] : senderEmail;
  const provider = client.email_provider || "sendgrid";

  if (!domain) {
    return {
      ok: false,
      status: 422,
      code: "NO_SENDER_DOMAIN",
      message: "No sender email configured. Set a sender email in Settings first.",
    };
  }

  const dnsHealth = await checkAllDns(domain, provider);
  const dnsScore = calculateDnsScore(dnsHealth);

  const now = new Date();
  const windowStart = new Date(now.getTime() - WINDOW_DAYS * 86400000).toISOString();
  let totalSends = 0;
  let bounceCount = 0;
  let complaintCount = 0;
  try {
    const campaigns = await fetchAllRows((afterId, pageSize) => {
      let q = supabase.from("campaigns")
        .select("id, sent_count, last_sent_at")
        .eq("workspace_id", workspaceId)
        .eq("channel", "email")
        .gte("last_sent_at", windowStart)
        .lt("last_sent_at", now.toISOString())
        .order("id").limit(pageSize);
      if (afterId != null) q = q.gt("id", String(afterId));
      return q;
    }, { hardCap: 10000 });
    totalSends = campaigns.reduce((sum, c) => sum + (c.sent_count ?? 0), 0);
    const sentAt = new Map(campaigns.map(c => [c.id, Date.parse(c.last_sent_at ?? "")]));
    const unique = new Set<string>();
    let eventCount = 0;
    for (let i = 0; i < campaigns.length; i += 100) {
      const events = await fetchAllRows((afterId, pageSize) => {
        let q = supabase.from("campaign_events")
          .select("id, campaign_id, subscriber_id, email, event_type, occurred_at")
          .eq("workspace_id", workspaceId)
          .in("campaign_id", campaigns.slice(i, i + 100).map(c => c.id))
          .in("event_type", ["bounce", "complaint"])
          .gte("occurred_at", windowStart)
          .lt("occurred_at", now.toISOString())
          .order("id").limit(pageSize);
        if (afterId != null) q = q.gt("id", String(afterId));
        return q;
      }, { hardCap: 50000 - eventCount });
      eventCount += events.length;
      if (eventCount >= 50000) throw new Error("Deliverability event limit exceeded");
      for (const event of events) {
        const start = event.campaign_id ? sentAt.get(event.campaign_id) : undefined;
        if (start == null || Date.parse(event.occurred_at) < start) continue;
        const who = event.subscriber_id ?? event.email?.trim().toLowerCase();
        if (!who) continue;
        const key = JSON.stringify([event.campaign_id, event.event_type, who]);
        if (unique.has(key)) continue;
        unique.add(key);
        if (event.event_type === "bounce") bounceCount++;
        if (event.event_type === "complaint") complaintCount++;
      }
    }
  } catch {
    return { ok: false, status: 503, code: "REPORT_UNAVAILABLE", message: "Could not compute complete deliverability statistics." };
  }

  const bounceRate = totalSends > 0 ? bounceCount / totalSends : 0;
  const complaintRate = totalSends > 0 ? complaintCount / totalSends : 0;
  const bounceScore = calculateBounceScore(bounceRate);
  const complaintScore = calculateComplaintScore(complaintRate);

  return {
    ok: true,
    overview: {
      score: calculateOverallScore(dnsScore, bounceScore, complaintScore),
      dnsScore,
      bounceScore,
      complaintScore,
      dnsHealth,
      bounceRate: Math.round(bounceRate * 10000) / 10000,
      complaintRate: Math.round(complaintRate * 10000) / 10000,
      totalSends,
      recommendations: totalSends > 0 ? generateRecommendations(dnsHealth, bounceRate, complaintRate) : [
        ...generateRecommendations(dnsHealth, 0, 0).filter(rec => rec.category === "dns"),
        { priority: 2, category: "general", title: "No recent sending history", description: "Bounce and complaint rates cannot be assessed until email campaigns have been sent." },
      ],
    },
  };
}

/** Shared domain-shape validation for the DNS check endpoints. */
export function isValidDomain(domain: string): boolean {
  return /^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?)+$/.test(
    domain
  );
}

/** Resolve the email provider configured for a workspace, defaulting to sendgrid. */
export async function getWorkspaceProvider(workspaceId: string): Promise<string> {
  const { data } = await getSupabaseClient()
    .from("clients")
    .select("email_provider")
    .eq("id", workspaceId)
    .maybeSingle();
  return data?.email_provider || "sendgrid";
}
