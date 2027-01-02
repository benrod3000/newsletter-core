import { createHmac, timingSafeEqual } from "node:crypto";

type Attribution = [
  kind: "campaign-click" | "campaign-open" | "lead-magnet" | "form-open" | "form-download",
  campaignOrSubmissionId: string | null, subscriberId: string, destination?: string, title?: string | null,
];

export function signTracking(...fields: Attribution): string | null {
  const secret = process.env.JWT_SECRET;
  if (!secret) return null;
  return createHmac("sha256", secret)
    .update(JSON.stringify(["veloce-tracking-v1", ...fields]))
    .digest("hex");
}

export function verifyTracking(signature: string | null, ...fields: Attribution): boolean {
  if (!signature || !/^[a-f0-9]{64}$/.test(signature)) return false;
  const expected = signTracking(...fields);
  return expected !== null && timingSafeEqual(Buffer.from(signature, "hex"), Buffer.from(expected, "hex"));
}

// Public form attempts produce UUIDv8 keys. Older clients get a random UUIDv4.
export function isSubmissionId(id: string | null): id is string {
  return !!id && /^[0-9a-f]{8}-[0-9a-f]{4}-[48][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id);
}

// Older download links have one more layer of encoding than campaign links.
export function trackedDestination(raw: string | null): string | null {
  if (!raw) return null;
  try {
    const value = /^https?:\/\//i.test(raw) ? raw : decodeURIComponent(raw);
    if (!/^https?:\/\//i.test(value) || Array.from(value).some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)) return null;
    const url = new URL(value);
    return url.hostname && !url.username && !url.password ? value : null;
  } catch { return null; }
}
