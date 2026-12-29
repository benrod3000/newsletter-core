// Count only the markers written on contact creation. Never return an
// operator identifier, form slug or an arbitrary stored value to the caller.
export function contactSources(rows: { consent_source?: string | null }[], expected: number | null) {
  if (!expected || rows.length !== expected) return null;
  const counts = { forms: 0, imports: 0, unknown: 0 };
  for (const { consent_source: source } of rows) {
    if (typeof source === "string" && /^widget:\S+$/.test(source)) counts.forms++;
    else if (typeof source === "string" && /^import:\S+$/.test(source) &&
      source !== "import:backfill-065") counts.imports++;
    else counts.unknown++;
  }
  return counts;
}
