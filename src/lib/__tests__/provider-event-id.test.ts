import { describe, it, expect } from "vitest";
import { sendGridEventId } from "../email/provider-event-id";
const base = { workspaceId:"w1", campaignId:"c1", subscriberId:"s1", eventType:"bounce", occurredAt:"2026-12-01T00:00:00.000Z", providerEventId:"event-1" };
describe("SendGrid event identity", () => {
  it("is a stable UUID across retries", () => {
    expect(sendGridEventId(base)).toBe(sendGridEventId({...base}));
    expect(sendGridEventId(base)).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-8[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  });
  it("isolates provider event identities by workspace", () => {
    expect(sendGridEventId(base)).not.toBe(sendGridEventId({...base,workspaceId:"w2"}));
  });
  it("distinguishes different provider events", () => {
    expect(sendGridEventId(base)).not.toBe(sendGridEventId({...base,providerEventId:"event-2"}));
  });
  it("uses a deterministic legacy fingerprint and separates event types and messages", () => {
    const legacy = {...base,providerEventId:undefined,messageId:"m1"};
    expect(sendGridEventId(legacy)).toBe(sendGridEventId({...legacy}));
    expect(sendGridEventId(legacy)).not.toBe(sendGridEventId({...legacy,eventType:"complaint"}));
    expect(sendGridEventId(legacy)).not.toBe(sendGridEventId({...legacy,messageId:"m2"}));
  });
});
