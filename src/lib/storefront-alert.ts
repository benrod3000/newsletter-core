import { z } from "zod";

const id = z.string().trim().min(1).max(128);
const bindingSchema = z.strictObject({
  workspace: id, shop: id, installation: id, product: id, form: id,
  active: z.literal(true), cities: z.array(id).min(1).max(100),
  notice: z.string().min(1).max(1000), version: id,
});
const submission = z.strictObject({
  attempt: z.uuid(), email: z.string().trim().toLowerCase().pipe(z.email().max(254)),
  cities: z.array(id).min(1).max(20), version: id, localAlerts: z.literal(true),
});

export type AlertBinding = Omit<z.input<typeof bindingSchema>, "active"> & { active: boolean };
export type SavedAlert = {
  workspace: string; shop: string; installation: string; product: string; form: string;
  email: string; cities: string[]; notice: string; version: string; recordedAt: string;
};
export type AlertLedger = {
  attempts: ReadonlyMap<string, string>;
  alerts: ReadonlyMap<string, SavedAlert>;
};
type Decision = { status: "invalid" | "blocked" | "conflict" | "replay" | "needs-verification" }
  | { status: "save" | "duplicate"; attemptKey: string; fingerprint: string; subjectKey: string; alert: SavedAlert };

// Offline decision model only. The caller must authenticate the storefront,
// resolve the active binding and load current suppression for the normalized
// address inside the same transaction as both ledger writes. Never expose
// these internal decisions or keys in responses or logs.
export function planAlert(binding: AlertBinding, body: unknown, ledger: AlertLedger,
  lookup: (identity: { workspace: string; shop: string; product: string; email: string }) => "clear" | "suppressed" | "withdrawn" | "unknown", now: Date): Decision {
  const context = bindingSchema.safeParse(binding);
  if (!context.success) return { status: "blocked" };
  const input = submission.safeParse(body);
  if (!input.success || !Number.isFinite(now.getTime())) return { status: "invalid" };
  const { workspace, shop, installation, product, form, version, notice } = context.data;
  const { attempt, email } = input.data;
  const cities = [...new Set(input.data.cities)].sort();
  if (input.data.version !== version || cities.some(city => !context.data.cities.includes(city))) {
    return { status: "invalid" };
  }
  if (lookup({ workspace, shop, product, email }) !== "clear") return { status: "blocked" };
  const scope = [workspace, shop, installation, product, form];
  const attemptKey = JSON.stringify([...scope, attempt]);
  const subjectKey = JSON.stringify([...scope, email]);
  const fingerprint = JSON.stringify([email, cities, version, notice]);
  const prior = ledger.attempts.get(attemptKey);
  if (prior !== undefined && prior !== fingerprint) return { status: "conflict" };
  const existing = ledger.alerts.get(subjectKey);
  if (existing) {
    if (JSON.stringify([existing.email, existing.cities, existing.version, existing.notice]) !== fingerprint) {
      return { status: "needs-verification" };
    }
    if (prior !== undefined) return { status: "replay" };
    return { status: "duplicate", attemptKey, fingerprint, subjectKey, alert: existing };
  }
  if (prior !== undefined) return { status: "blocked" };
  return { status: "save", attemptKey, fingerprint, subjectKey, alert: {
    workspace, shop, installation, product, form, email, cities, version, notice,
    recordedAt: now.toISOString(),
  } };
}
