import { createHash } from "node:crypto";

export function deliveryConfigFingerprint(config: { provider: string; sandbox?: boolean; credentials: Record<string, unknown> }): string {
  const entries = Object.entries(config.credentials).filter(([, value]) => value !== undefined).sort(([a], [b]) => a.localeCompare(b));
  return createHash("sha256").update(JSON.stringify([config.provider, config.sandbox === true, entries])).digest("hex");
}
