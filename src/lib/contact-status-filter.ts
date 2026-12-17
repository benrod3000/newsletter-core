/** One status predicate for Contacts and CSV export, in memory or in PostgREST. */
const STATUSES = ["confirmed", "pending", "unsubscribed", "suppressed", "active", "at_risk", "cold"] as const;
export type ContactStatus = typeof STATUSES[number] | null;
export function parseContactStatus(params: URLSearchParams): ContactStatus {
  const values = params.getAll("status");
  if (!values.length) return null;
  if (values.length !== 1 || !STATUSES.includes(values[0] as typeof STATUSES[number])) throw new Error("Invalid contact status");
  return values[0] as ContactStatus;
}
type Clause = [string, string | boolean];
function clauses(status: ContactStatus): Clause[] {
  switch (status) {
    case "confirmed": return [["confirmed", true], ["suppressed", false]];
    case "pending": return [["confirmed", false], ["suppressed", false]];
    case "unsubscribed": return [["suppressed", true], ["suppressed_reason", "unsubscribe"]];
    case "suppressed": return [["suppressed", true]];
    case "active": case "at_risk": case "cold": return [["health_score", status]];
    default: return [];
  }
}
export function matchesContactStatus(row: { confirmed?: boolean | null; suppressed?: boolean | null; suppressed_reason?: string | null; health_score?: string | null }, status: ContactStatus): boolean {
  return clauses(status).every(([key, value]) => row[key as keyof typeof row] === value);
}
export function applyContactStatus<Q extends { eq: (column: string, value: string | boolean) => Q }>(query: Q, status: ContactStatus, relation?: string): Q {
  for (const [key, value] of clauses(status)) query = query.eq(relation ? relation + "." + key : key, value);
  return query;
}
