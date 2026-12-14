import { createHash } from "node:crypto";

/** Stable, namespaced UUID using a provider event ID, or a legacy event fingerprint. */
export function sendGridEventId(input: {
  workspaceId: string;
  campaignId: string;
  subscriberId: string;
  eventType: string;
  occurredAt: string;
  providerEventId?: string;
  messageId?: string;
}): string {
  const key = input.providerEventId
    ? ["sendgrid", input.workspaceId, input.providerEventId]
    : ["sendgrid-legacy", input.workspaceId, input.campaignId, input.subscriberId,
      input.eventType, input.occurredAt, input.messageId ?? ""];
  const bytes = createHash("sha256").update(JSON.stringify(key)).digest().subarray(0, 16);
  // RFC 9562 custom version 8 UUID, RFC variant.
  bytes[6] = (bytes[6] & 0x0f) | 0x80;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join("-");
}
