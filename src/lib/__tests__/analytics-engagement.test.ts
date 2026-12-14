import { describe, expect, it } from "vitest";
import { countCohortEngagement, type EngagementEvent } from "../analytics-engagement";

const start = Date.parse("2026-12-01T00:00:00Z");
const end = start + 86400000;
const windows = new Map([["a", { start, end }]]);
const event = (overrides: Partial<EngagementEvent> = {}): EngagementEvent => ({
  campaign_id: "a", event_type: "open", subscriber_id: "s1", email: "a@example.com",
  occurred_at: new Date(start).toISOString(), ...overrides,
});
describe("cohort engagement", () => {
  it("counts repeat opens once and clicks separately", () => {
    const count = countCohortEngagement([event(), event(), event({event_type:"click"})], windows);
    expect(count("a","open")).toBe(1);
    expect(count("a","click")).toBe(1);
  });
  it("excludes pre-send, end-boundary, invalid and unrelated events", () => {
    const count = countCohortEngagement([
      event({occurred_at:new Date(start-1).toISOString()}),
      event({occurred_at:new Date(end).toISOString()}),
      event({occurred_at:"invalid"}), event({campaign_id:"b"})
    ], windows);
    expect(count("a","open")).toBe(0);
  });
  it("normalizes legacy email identities and ignores anonymous rows", () => {
    const count = countCohortEngagement([
      event({subscriber_id:null,email:" A@example.com "}),
      event({subscriber_id:null,email:"a@example.com"}),
      event({subscriber_id:null,email:null})
    ], windows);
    expect(count("a","open")).toBe(1);
  });
});
