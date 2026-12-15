/** Event ratio, not unique-person conversion. Missing denominator is unknown. */
export function formConversionRate(impressions: number | null, submissions: number | null): number | null {
  if (impressions === null || submissions === null ||
      !Number.isSafeInteger(impressions) || !Number.isSafeInteger(submissions) ||
      impressions <= 0 || submissions < 0) return null;
  return submissions / impressions * 100;
}
