import { deliveryConfigFingerprint } from "@/lib/delivery-config-fingerprint";
import type { DrainParams } from "@/lib/send-queue";
import { campaignOutcome, reconcileAttemptOutcome } from "@/lib/campaign-lifecycle";
import { NextRequest } from "next/server";
import { requireCronSecret } from "@/lib/cron-auth";
import { apiSuccess, apiInternalError } from "@/lib/api-response";
import { getSupabaseClient } from "@/lib/supabase";
import { drainCampaignJob } from "@/lib/send-queue";
import { buildDispatcherConfig } from "@/lib/email/dispatcher";
import { logError, logWarn } from "@/lib/logger";

/**
 * GET /api/admin/campaigns/recover
 *
 * Finishes campaign jobs that stopped partway - a function timeout, a crash, or
 * a deploy mid-send. A job is "unfinished" iff it still has pending recipient
 * rows, so recovery is just: drain it again.
 *
 * The previous implementation reconstructed the remaining recipients as
 * `subscribers LIMIT total OFFSET sent_so_far`. That offset indexed into an
 * unordered query and ignored the campaign's audience and geo filters entirely,
 * so recovery could email people who were never part of the campaign. Per-
 * recipient rows (migration 044) remove the guesswork.
 */
export const maxDuration = 120;

/** Leave headroom under maxDuration to record results and respond. */
const DRAIN_BUDGET_MS = 100_000;
/** Only touch jobs that have been quiet for a while, so we never race a live send. */
const STALE_AFTER_MS = 15 * 60 * 1000;
const MAX_JOBS_PER_RUN = 5;

export async function GET(req: NextRequest) {
  const auth = requireCronSecret(req);
  if (auth) return auth;

  const supabase = getSupabaseClient();
  const startedAt = Date.now();

  try {
    const staleTime = new Date(Date.now() - STALE_AFTER_MS).toISOString();

    const pendingReview = await countPendingReview(supabase, staleTime);
    const { data: jobs, error: jobsError } = await supabase
      .from("campaign_jobs")
      .select("id, campaign_id, workspace_id, started_at, total, sent_so_far, channel, delivery_attempt_id, delivery_snapshot")
      .eq("status", "sending")
      .lt("started_at", staleTime)
      .order("started_at", { ascending: true })
      .limit(MAX_JOBS_PER_RUN);

    if (jobsError) {
      logError(jobsError, { scope: "recover.listJobs" });
      return apiInternalError("Failed to query campaign jobs");
    }
    await reconcileStaleCampaigns(supabase, staleTime);
    if (!jobs?.length) {
      return apiSuccess({ recovered: 0, pendingReview, message: "No unfinished jobs" });
    }

    const results: Array<{ jobId: string; sent: number; remaining: number }> = [];

    for (const job of jobs) {
      // Don't start a job we can't make progress on.
      if (Date.now() - startedAt > DRAIN_BUDGET_MS / 2) {
        logWarn("recover: budget spent, remaining jobs left for next run", {
          processed: results.length,
        });
        break;
      }

      if (!job.campaign_id) {
        // Ad-hoc blast: the message no longer exists anywhere to re-render from.
        await closeJob(supabase, job.id, "failed");
        continue;
      }

      const { data: campaign, error: campaignError } = await supabase
        .from("campaigns")
        .select("id, workspace_id, status, updated_at, last_sent_at, delivery_attempt_id, subject, editor_html, editor_css, plain_text, sms_body")
        .eq("id", job.campaign_id)
        .eq("workspace_id", job.workspace_id)
        .maybeSingle();

      if (campaignError) { logError(campaignError, { scope: "recover.loadCampaign", jobId: job.id }); continue; }
      if (!campaign) {
        await closeJob(supabase, job.id, "failed");
        continue;
      }

      if (campaign.status !== "sending") continue;
      const { data: latest, error: latestError } = await supabase.from("campaign_jobs")
        .select("id").eq("campaign_id", campaign.id).eq("workspace_id", campaign.workspace_id)
        .order("started_at", { ascending: false }).limit(1).maybeSingle();
      if (latestError || latest?.id !== job.id) continue;
      if (!job.delivery_attempt_id || job.delivery_attempt_id !== campaign.delivery_attempt_id || !job.delivery_snapshot) continue;
      const snapshot = job.delivery_snapshot as unknown as Pick<DrainParams, "clickListId" | "subject" | "message" | "messageHtml" | "messageCss" | "baseUrl" | "fromEmail" | "fromName" | "branding" | "smsBody" | "smsFrom"> & { provider: string; sandbox: boolean; configFingerprint?: string; smsFingerprint?: string };

      const { data: client, error: clientError } = await supabase
        .from("clients")
        .select("email_provider, fallback_provider, sandbox_mode, sendgrid_api_key, resend_api_key, ses_access_key, ses_secret_key, ses_region, sender_email, sender_name, twilio_account_sid, twilio_auth_token, twilio_phone_number")
        .eq("id", campaign.workspace_id)
        .maybeSingle();

      // Discarded until migration 055, which is what made this survivable: the
      // select referenced two columns that did not exist, so `client` was always
      // null and recovery re-sent through whatever buildDispatcherConfig({})
      // defaults to. Recovering a campaign onto the wrong provider and the wrong
      // from-address is worse than leaving it for a human.
      if (clientError || !client) {
        logError(clientError ?? new Error("workspace not found"), {
          scope: "recover.loadWorkspace",
          workspaceId: campaign.workspace_id,
          jobId: job.id,
        });
        continue;
      }

      const dispatchConfig = {
        ...buildDispatcherConfig(client),
        sandbox: client.sandbox_mode === true,
      };

      /*
       * The channel comes off the JOB, not the campaign.
       *
       * That distinction is the reason `campaign_jobs.channel` is denormalized.
       * Recovery runs hours or days after the job was queued, and reading the
       * campaign would mean a campaign edited in between decides how its
       * already-queued recipients are sent.
       *
       * Getting this wrong is not a cosmetic error. The drain passes the channel
       * into `claim_campaign_recipients`, which re-checks opt-out at dispatch
       * time against the consent column for that channel. Re-draining an SMS job
       * as email would mark every recipient without separate email consent as
       * permanently `failed`, and recovery is the one path where nobody is
       * watching.
       */
      if (dispatchConfig.provider !== snapshot.provider || dispatchConfig.sandbox !== snapshot.sandbox) continue;
      if (!snapshot.configFingerprint || snapshot.configFingerprint !== deliveryConfigFingerprint(dispatchConfig)) {
        logWarn("Recovery held: provider configuration changed or unverified", { jobId: job.id });
        continue;
      }
      const channel = job.channel === "sms" ? "sms" : "email";

      if (channel === "sms" && !snapshot.smsBody) {
        // The body it was queued with is gone. Nothing to re-render from, same
        // as the missing-campaign case above.
        await closeJob(supabase, job.id, "failed");
        continue;
      }

      if (channel === "sms" && snapshot.smsFingerprint !== deliveryConfigFingerprint({
        provider: "twilio", sandbox: client.sandbox_mode === true,
        credentials: { twilioAccountSid: client.twilio_account_sid ?? undefined, twilioAuthToken: client.twilio_auth_token ?? undefined, twilioPhoneNumber: client.twilio_phone_number ?? undefined }
      })) continue;
      const result = await drainCampaignJob({
        clickListId: snapshot.clickListId,
        jobId: job.id,
        channel,
        smsBody: snapshot.smsBody ?? undefined,
        smsFrom: snapshot.smsFrom ?? undefined,
        smsConfig: {
          provider: "twilio",
          credentials: {
            twilioAccountSid: client.twilio_account_sid ?? undefined,
            twilioAuthToken: client.twilio_auth_token ?? undefined,
            twilioPhoneNumber: client.twilio_phone_number ?? undefined,
          },
          sandbox: client.sandbox_mode === true,
        },
        workspaceId: campaign.workspace_id,
        campaignId: campaign.id,
        subject: snapshot.subject,
        message: snapshot.message,
        messageHtml: snapshot.messageHtml,
        messageCss: snapshot.messageCss,
        // Was `process.env.NEXT_PUBLIC_APP_URL || ""`, which is the frontend -
        // so a campaign finished by recovery mailed the remainder of its
        // audience with dead tracking, dead click-throughs and a dead
        // unsubscribe link, and with "" as the fallback, links reading
        // "/api/track/open?..." with no origin at all.
        baseUrl: snapshot.baseUrl,
        fromEmail: snapshot.fromEmail,
        fromName: snapshot.fromName,
        branding: snapshot.branding,
        dispatchConfig,
        timeBudgetMs: Math.max(10_000, DRAIN_BUDGET_MS - (Date.now() - startedAt)),
      });

      const { error: syncError } = await supabase.from("campaigns")
        .update({ ...campaignOutcome(result), updated_by: "cron" })
        .eq("id", campaign.id).eq("workspace_id", campaign.workspace_id).eq("status", "sending").eq("updated_at", campaign.updated_at);
      if (syncError) logError(syncError, { scope: "recover.syncCampaign", jobId: job.id });
      results.push({ jobId: job.id, sent: result.sentCount, remaining: result.remaining });
    }

    return apiSuccess({
      pendingReview,
      recovered: results.length,
      jobs: results,
      message: `Processed ${results.length} unfinished job(s)`,
    });
  } catch (err) {
    logError(err, { scope: "recover" });
    return apiInternalError("Recovery failed");
  }
}

async function closeJob(
  supabase: ReturnType<typeof getSupabaseClient>,
  jobId: string,
  status: "failed" | "complete"
) {
  await supabase
    .from("campaign_jobs")
    .update({ status, completed_at: new Date().toISOString() })
    .eq("id", jobId);
}

/** Reconcile stale claims without automatically re-sending an ambiguous job. */
async function reconcileStaleCampaigns(supabase: ReturnType<typeof getSupabaseClient>, staleTime: string) {
  const { data: campaigns, error } = await supabase.from("campaigns")
    .select("id, workspace_id, updated_at, last_sent_at, delivery_attempt_id").eq("status", "sending")
    .lt("updated_at", staleTime).order("updated_at").limit(MAX_JOBS_PER_RUN);
  if (error) { logError(error, { scope: "recover.staleCampaigns" }); return; }
  for (const campaign of campaigns ?? []) {
    const { data: job, error: jobError } = await supabase.from("campaign_jobs")
      .select("id, status, sent_so_far, started_at, delivery_attempt_id").eq("campaign_id", campaign.id)
      .eq("workspace_id", campaign.workspace_id).order("started_at", { ascending: false })
      .limit(1).maybeSingle();
    if (jobError) { logError(jobError, { scope: "recover.staleJob" }); continue; }
    const outcome = reconcileAttemptOutcome(campaign.delivery_attempt_id, job);
    if (!outcome) {
      if (!job || !campaign.delivery_attempt_id || job.delivery_attempt_id !== campaign.delivery_attempt_id) {
        logWarn("Recovery held: missing or mismatched delivery identity", { campaignId: campaign.id });
      }
      continue;
    }
    const { error: updateError } = await supabase.from("campaigns").update({ ...outcome, scheduled_for: null, updated_by: "cron" })
      .eq("id", campaign.id).eq("workspace_id", campaign.workspace_id)
      .eq("status", "sending").eq("updated_at", campaign.updated_at)
      .eq("delivery_attempt_id", campaign.delivery_attempt_id!);
    if (updateError) logError(updateError, { scope: "recover.reconcileCampaign" });
  }
}

// Snapshot before recovery, independent of job status and the five-job drain limit.
// Only count started dispatches. Normal queued recipients have no start time.
async function countPendingReview(db: ReturnType<typeof getSupabaseClient>, cutoff: string) {
  const scope = "recover.deliveryReview";
  try {
    const { count, error } = await db.from("campaign_job_recipients")
      .select("*", { head: true, count: "exact" })
      .eq("status", "pending").lt("dispatch_started_at", cutoff)
      .abortSignal(AbortSignal.timeout(3000));
    if (!error && typeof count === "number" && Number.isSafeInteger(count) && count >= 0) {
      if (count > 0) {
        logError(new Error("Stale dispatches require provider review"), { scope, count });
      }
      return count;
    }
  } catch {
    // Keep database details out of the incident and continue normal recovery.
  }
  logError(new Error("Delivery review count unavailable"), { scope });
  return null;
}
