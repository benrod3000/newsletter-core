export const ANALYTICS_NOTICE = "Allow this sender to measure my email opens, link clicks and download clicks.";
export const MARKETING_NOTICE = "By submitting, you agree to receive emails from this sender.";

// Use only on INSERT. A public form cannot change an existing contact's choices.
export function newCapturePermission(subscribes: boolean, choice: unknown, version: unknown) {
  const allowed = subscribes && choice === true && version === "capture-analytics-v1";
  const notice = !subscribes ? "No marketing permission requested."
    : version === "capture-analytics-v1" ? MARKETING_NOTICE : "Legacy widget subscription setting enabled.";
  return {
    consent_email_marketing: subscribes,
    consent_analytics_tracking: allowed,
    consent_version: version === "capture-analytics-v1" ? "capture-analytics-v1" : "widget-2026",
    consent_text: allowed ? notice + " " + ANALYTICS_NOTICE : notice,
  };
}
