import { createHmac, timingSafeEqual } from "node:crypto";

export type ReviewScope = { workspaceId: string; campaignId: string; userId: string; revision: string };
const TTL = 2 * 60 * 60 * 1000;

// Domain-separated from session JWTs, never accepted as an authentication token.
function signature(scope: ReviewScope, expires: number): string {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error("JWT_SECRET required for broadcast review");
  const key = createHmac("sha256", secret).update("veloce:broadcast-review:v1").digest();
  return createHmac("sha256", key).update(JSON.stringify([
    scope.workspaceId, scope.campaignId, scope.userId, scope.revision, expires,
  ])).digest("hex");
}

export function issueReviewReceipt(scope: ReviewScope, now = Date.now()): string {
  const expires = now + TTL;
  return `${expires}.${signature(scope, expires)}`;
}

export function verifyReviewReceipt(receipt: unknown, scope: ReviewScope, now = Date.now()): boolean {
  if (typeof receipt !== "string" || !/^\d{13}\.[a-f0-9]{64}$/.test(receipt)) return false;
  const [time, sig] = receipt.split(".");
  const expires = Number(time);
  if (!Number.isSafeInteger(expires) || expires <= now || expires > now + TTL) return false;
  try {
    return timingSafeEqual(Buffer.from(sig, "hex"), Buffer.from(signature(scope, expires), "hex"));
  } catch { return false; }
}
