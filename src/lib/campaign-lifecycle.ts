/**
 * Campaign Lifecycle State Machine.
 *
 * Defines valid states and transitions for campaigns.
 * Every state change emits a domain event via the EventBus,
 * which the activity log subscriber captures.
 *
 * States:
 *   draft     - being edited, not yet ready
 *   scheduled - queued for future delivery
 *   queued    - in the send queue, waiting for processing
 *   preparing - resolving recipients, building email content
 *   sending   - actively dispatching to recipients
 *   retrying  - transient failure, will retry
 *   paused    - manually paused mid-send (future)
 *   completed - all recipients processed (may have partial failures)
 *   failed    - all recipients failed or permanent error
 *   cancelled - manually cancelled before sending
 */

export type CampaignStatus =
  | "draft"
  | "scheduled"
  | "queued"
  | "preparing"
  | "sending"
  | "retrying"
  | "paused"
  | "completed"
  | "failed"
  | "cancelled"
  | "sent"; // legacy alias for "completed"

/** Valid transitions from each state */
const TRANSITIONS: Record<CampaignStatus, CampaignStatus[]> = {
  draft:     ["scheduled", "cancelled"],
  scheduled: ["queued", "cancelled"],
  queued:    ["preparing", "cancelled", "failed"],
  preparing: ["sending", "failed", "cancelled"],
  sending:   ["retrying", "completed", "sent", "failed", "paused"],
  retrying:  ["sending", "completed", "sent", "failed"],
  paused:    ["sending", "cancelled"],
  completed: [],  // terminal
  sent:      [],  // terminal (legacy)
  failed:    [],  // terminal
  cancelled: [],  // terminal
};

/** Human-readable labels for UI display */
export const STATUS_LABELS: Record<CampaignStatus, string> = {
  draft:     "Draft",
  scheduled: "Scheduled",
  queued:    "Queued",
  preparing: "Preparing",
  sending:   "Sending",
  retrying:  "Retrying",
  paused:    "Paused",
  completed: "Sent",
  sent:      "Sent",
  failed:    "Failed",
  cancelled: "Cancelled",
};

/** Statuses that indicate the campaign is actively processing */
export const ACTIVE_STATUSES: CampaignStatus[] = ["queued", "preparing", "sending", "retrying", "paused"];

/** Statuses that are terminal (no further transitions) */
export const TERMINAL_STATUSES: CampaignStatus[] = ["completed", "failed", "cancelled"];

/**
 * Validate a state transition. Returns true if the transition is allowed.
 */
export function canTransition(from: CampaignStatus, to: CampaignStatus): boolean {
  const allowed = TRANSITIONS[from];
  if (!allowed) return false;
  return allowed.includes(to);
}

/**
 * Transition a campaign to a new status. Throws if the transition is invalid.
 * Use this as the single source of truth for all status changes.
 */
export function transition(from: CampaignStatus, to: CampaignStatus): CampaignStatus {
  if (!canTransition(from, to)) {
    throw new Error(`Invalid campaign transition: ${from} → ${to}`);
  }
  return to;
}

/** Map durable recipient totals onto the currently deployed status constraint. */
export function campaignOutcome(result: { sentCount: number; failedCount: number; remaining: number }) {
  const { sentCount, failedCount, remaining } = result;
  return {
    status: remaining > 0 ? "sending" : sentCount > 0 ? "sent" : "draft",
    sent_count: sentCount,
    last_error: remaining > 0 ? `Partial send: ${remaining} recipient(s) pending recovery`
      : sentCount === 0 ? (failedCount > 0 ? "All recipients failed" : "No eligible recipients")
      : failedCount > 0 ? `${failedCount} recipient(s) failed` : null,
  };
}

/** Legacy claims without a timestamp cannot safely identify an attempt. */
export function belongsToAttempt(jobStarted: string | null, claimStarted: string | null): boolean {
  return !!jobStarted && !!claimStarted && Date.parse(jobStarted) >= Date.parse(claimStarted);
}

/** Never infer that an attempt did not send from missing/mismatched job history.
 * An uncertain claim remains held for explicit operational reconciliation. */
export function reconcileAttemptOutcome(attemptId: string | null, job: {
  delivery_attempt_id: string | null; status: string | null; sent_so_far: number | null;
} | null) {
  if (!attemptId || !job || job.delivery_attempt_id !== attemptId) return null;
  if (job.status !== "complete" && job.status !== "failed") return null;
  if (typeof job.sent_so_far !== "number" || !Number.isSafeInteger(job.sent_so_far) || job.sent_so_far < 0) return null;
  return campaignOutcome({ sentCount: job.sent_so_far, failedCount: job.status === "failed" ? 1 : 0, remaining: 0 });
}
