import { deliveryConfigFingerprint } from "@/lib/delivery-config-fingerprint";
import { getSupabaseClient } from "@/lib/supabase";
import { checkSendingLimit } from "@/lib/sending-limits";
import {
  enqueueCampaignJob,
  drainCampaignJob,
  DEFAULT_TIME_BUDGET_MS,
  type Channel,
} from "@/lib/send-queue";
import type { GeoFilter } from "@/lib/geo-utils";
import { buildDispatcherConfig, type DispatchConfig } from "@/lib/email/dispatcher";
import { resolveBranding, type Branding } from "@/lib/branding";
import { PLATFORM_FALLBACK_FROM_EMAIL } from "@/lib/platform-sender";
import type { SmsDispatchConfig } from "@/lib/sms/dispatcher";

/**
 * Audience selector.
 *
 * The template-literal member is what makes this a real union - the previous
 * `| string` collapsed it back to `string`, so a typo'd audience compiled fine
 * and silently sent to the wrong people.
 */
/**
 * The audiences a campaign may target.
 *
 * `geo` behaves as "all", narrowed by the campaign's `geo_filter` columns rather
 * than by the audience string itself - `campaign_audience()` matches none of its
 * audience branches for it, which leaves every subscriber eligible before the
 * country/region/city/radius parameters are applied.
 */
export type Audience = "all" | "confirmed" | "pending" | "claimed_offer" | "geo" | `list:${string}`;

/** The fixed audiences, as a value - see isValidAudience. */
export const FIXED_AUDIENCES = ["all", "confirmed", "pending", "claimed_offer", "geo"] as const;

const LIST_AUDIENCE = /^list:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/**
 * Validate an audience before it reaches the database.
 *
 * There is a CHECK constraint on `campaigns.audience` saying the same thing, and it
 * had drifted from the UI twice: it never learned about lists, which made "Failed to
 * create campaign" the response to picking one, and then it never learned about
 * `geo`, which broke saving a draft the same way a day later. A constraint violation
 * surfaces as a 500 with no indication of which column was at fault, so each time it
 * read as the campaign feature being broken.
 *
 * Checking here makes the rejection a 400 that names the value, and leaves the
 * constraint as a backstop rather than the only gate. If you add an audience, add it
 * to this list, to the type above, and to the constraint - `audience-values.test.ts`
 * asserts the first two agree.
 */
export function isValidAudience(value: unknown): value is Audience {
  if (typeof value !== "string") return false;
  return (FIXED_AUDIENCES as readonly string[]).includes(value) || LIST_AUDIENCE.test(value);
}

/**
 * Look up the workspace's configured sending provider and build dispatch config.
 */
export async function getWorkspaceSender(
  supabase: ReturnType<typeof getSupabaseClient>,
  workspaceId: string
): Promise<{ fromEmail: string; fromName: string; dispatchConfig: DispatchConfig; sandboxMode: boolean | null; branding: Branding }> {
  const { data: client, error } = await supabase
    .from("clients")
    .select(
      "email_provider, fallback_provider, sandbox_mode, ses_from_email, sender_email, sender_name, sendgrid_api_key, resend_api_key, ses_access_key, ses_secret_key, ses_region, brand_colors, logo_url, name"
    )
    .eq("id", workspaceId)
    .maybeSingle();

  // This error was discarded until migration 055. supabase-js resolves failures
  // as { error } rather than throwing, so a rejected select left `client` null and
  // every field below fell through to its default - which silently rewrote the
  // workspace's provider to "sendgrid" and its from-address to the platform fallback.
  // A workspace that picked Resend would have been dispatched through SendGrid.
  // Failing loudly is correct: sending with the wrong provider and the wrong
  // sender is worse than not sending.
  if (error || !client) {
    throw new Error(
      `Could not load sending configuration for workspace ${workspaceId}: ${
        error?.message ?? "workspace not found"
      }`
    );
  }

  return {
    sandboxMode: client.sandbox_mode,
    branding: resolveBranding(client),
    fromEmail:
      client.sender_email || client.ses_from_email || process.env.SENDGRID_FROM_EMAIL || PLATFORM_FALLBACK_FROM_EMAIL,
    fromName: client.sender_name || "Veloce",
    dispatchConfig: { ...buildDispatcherConfig(client), sandbox: client.sandbox_mode === true },
  };
}

/**
 * Resolve a workspace's SMS sender.
 *
 * Separate from `getWorkspaceSender` rather than folded into it, because the two
 * fail differently and an email campaign must not be blocked by absent Twilio
 * credentials.
 *
 * Throws rather than defaulting, for the reason recorded on the email twin: a
 * discarded error there once left `client` null, which silently rewrote a
 * workspace's provider to SendGrid and its from-address to the platform
 * fallback. Sending from the wrong number is worse than not sending, and more so
 * for SMS - the sender number is what a recipient's STOP was recorded against,
 * so texting them from a different one ignores an opt-out they already gave.
 */
export async function getWorkspaceSmsSender(
  supabase: ReturnType<typeof getSupabaseClient>,
  workspaceId: string
): Promise<{ smsFrom: string; smsConfig: SmsDispatchConfig }> {
  const { data: client, error } = await supabase
    .from("clients")
    .select("sandbox_mode, twilio_account_sid, twilio_auth_token, twilio_phone_number")
    .eq("id", workspaceId)
    .maybeSingle();

  if (error || !client) {
    throw new Error(
      `Could not load SMS configuration for workspace ${workspaceId}: ${
        error?.message ?? "workspace not found"
      }`
    );
  }

  const sandbox = client.sandbox_mode === true;

  // In sandbox nothing reaches a carrier, so a workspace can exercise the whole
  // pipeline before it has a Twilio account. Outside sandbox, missing
  // credentials fail here - before enqueue writes any recipient rows.
  if (!sandbox && (!client.twilio_account_sid || !client.twilio_auth_token || !client.twilio_phone_number)) {
    throw new Error(
      "SMS is not configured for this workspace. Add Twilio credentials in Settings."
    );
  }

  return {
    smsFrom: client.twilio_phone_number || "+10000000000",
    smsConfig: {
      provider: "twilio",
      sandbox,
      credentials: {
        twilioAccountSid: client.twilio_account_sid ?? undefined,
        twilioAuthToken: client.twilio_auth_token ?? undefined,
        twilioPhoneNumber: client.twilio_phone_number ?? undefined,
      },
    },
  };
}

export interface SendCampaignBlastParams {
  workspaceId: string;
  subject: string;
  message: string;
  messageHtml: string;
  messageCss: string;
  audience: Audience | string;
  geoFilter: GeoFilter;
  campaignId: string | null;
  attemptId?: string;
  baseUrl: string;
  /** Override the drain time budget (defaults to the queue's own). */
  timeBudgetMs?: number;
  /** Defaults to email. */
  channel?: Channel;
  /** The SMS body with merge tags. Required when channel is sms. */
  smsBody?: string;
}

export interface SendCampaignBlastResult {
  jobId: string | null;
  queued: number;
  sentCount: number;
  failedCount: number;
  /** Recipients still pending. > 0 means recovery will finish the job. */
  remaining: number;
}

/**
 * Queue a campaign and send as much of it as fits in one invocation.
 *
 * Recipient selection happens in the database (see migration 044), so this
 * never materialises the list. Whatever is left when the time budget runs out
 * stays pending and is finished by /api/admin/campaigns/recover.
 */
export async function sendCampaignBlast(
  params: SendCampaignBlastParams
): Promise<SendCampaignBlastResult> {
  const supabase = getSupabaseClient();
  const { workspaceId, audience, geoFilter, campaignId } = params;
  const channel: Channel = params.channel ?? "email";

  if (channel === "sms" && !params.smsBody?.trim()) {
    // Before enqueue, so this cannot leave recipient rows behind for the
    // recovery cron to find.
    throw new Error("An SMS campaign needs a message body");
  }

  let clickListId: string | null = null;
  if (audience.startsWith("list:")) {
    const { data: list, error } = await supabase.from("subscriber_lists")
      .select("id,click_derived").eq("workspace_id", workspaceId).eq("id", audience.slice(5)).maybeSingle();
    if (error || !list || typeof list.click_derived !== "boolean") throw new Error("Cannot verify list origin");
    if (list.click_derived) {
      if (channel !== "email") throw new Error("Click lists are email only");
      clickListId = list.id;
    }
  }
  const { jobId, queued } = await enqueueCampaignJob({
    workspaceId,
    campaignId,
    attemptId: params.attemptId,
    audience,
    channel,
    geo: {
      country: geoFilter.country,
      regions: geoFilter.regions,
      cities: geoFilter.cities,
      center_lat: geoFilter.center_lat,
      center_lng: geoFilter.center_lng,
      radius_km: geoFilter.radius_km,
    },
  });

  if (queued === 0) {
    await supabase
      .from("campaign_jobs")
      .update({ status: "complete", completed_at: new Date().toISOString() })
      .eq("id", jobId);
    return { jobId, queued: 0, sentCount: 0, failedCount: 0, remaining: 0 };
  }

  // Enforced once, against the real recipient count, before anything is sent.
  //
  // A rejection has to close the job. enqueue has already written the recipient
  // rows, and a job sitting in 'sending' with pending rows is precisely what
  // /api/admin/campaigns/recover looks for - left open, the recovery cron would
  // drain the whole campaign 15 minutes later, past the limit that just
  // refused it.
  try {
    await checkSendingLimit(supabase, workspaceId, queued);
  } catch (err) {
    await supabase
      .from("campaign_jobs")
      .update({ status: "failed", completed_at: new Date().toISOString() })
      .eq("id", jobId);
    throw err;
  }

  // Same reasoning as the sending-limit check above, and the same handling: this
  // now throws rather than silently defaulting the provider, and the job is
  // already 'sending' with recipient rows written. Left open, the recovery cron
  // would pick it up and hit the identical failure 15 minutes later, forever.
  // Both senders resolve before the drain and both close the job on failure, for
  // the reason spelled out above: the recipient rows already exist, so a job left
  // in 'sending' is what the recovery cron hunts for, and it would hit the same
  // configuration failure on every run forever.
  let sender: Awaited<ReturnType<typeof getWorkspaceSender>>;
  let smsSender: Awaited<ReturnType<typeof getWorkspaceSmsSender>> | null = null;
  try {
    // The email sender is resolved for both channels: it is cheap, and it also
    // carries the branding the campaign shell needs. An SMS job additionally
    // needs its Twilio configuration.
    sender = await getWorkspaceSender(supabase, workspaceId);
    if (channel === "sms") {
      smsSender = await getWorkspaceSmsSender(supabase, workspaceId);
    }
  } catch (err) {
    await supabase
      .from("campaign_jobs")
      .update({ status: "failed", completed_at: new Date().toISOString() })
      .eq("id", jobId);
    throw err;
  }
  const { fromEmail, fromName, dispatchConfig, branding } = sender;

  const snapshot = { clickListId, subject: params.subject, message: params.message, messageHtml: params.messageHtml, messageCss: params.messageCss, baseUrl: params.baseUrl, fromEmail, fromName, branding, provider: dispatchConfig.provider, configFingerprint: deliveryConfigFingerprint(dispatchConfig), smsFingerprint: smsSender ? deliveryConfigFingerprint(smsSender.smsConfig) : null, sandbox: dispatchConfig.sandbox === true, smsBody: params.smsBody ?? null, smsFrom: smsSender?.smsFrom ?? null };
  const { error: snapshotError } = await supabase.from("campaign_jobs").update({ delivery_snapshot: JSON.parse(JSON.stringify(snapshot)) }).eq("id", jobId).is("delivery_snapshot", null);
  if (snapshotError) throw new Error("Could not persist delivery snapshot");
  const result = await drainCampaignJob({
    clickListId,
    jobId,
    workspaceId,
    campaignId,
    channel,
    subject: params.subject,
    message: params.message,
    messageHtml: params.messageHtml,
    messageCss: params.messageCss,
    baseUrl: params.baseUrl,
    fromEmail,
    fromName,
    dispatchConfig,
    branding,
    smsBody: params.smsBody,
    smsFrom: smsSender?.smsFrom,
    smsConfig: smsSender?.smsConfig,
    timeBudgetMs: params.timeBudgetMs ?? DEFAULT_TIME_BUDGET_MS,
  });

  return {
    jobId,
    queued,
    sentCount: result.sentCount,
    failedCount: result.failedCount,
    remaining: result.remaining,
  };
}
