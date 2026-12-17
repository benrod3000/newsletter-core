/** Activity evidence is calculated on read, never stored as a personal label.
 * Saved tags predate provenance and cannot safely be attributed or deleted. */
export const ACTIVITY_WINDOW_DAYS = 45;
export function recordedActivityTags(opens: unknown, clicks: unknown): string[] | null {
  if (typeof opens !== "number" || typeof clicks !== "number" ||
      !Number.isSafeInteger(opens) || !Number.isSafeInteger(clicks) || opens < 0 || clicks < 0) return null;
  return [...(opens > 0 ? ["recorded-open-activity"] : []), ...(clicks > 0 ? ["recorded-click-activity"] : [])];
}
