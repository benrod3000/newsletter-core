import { describe, expect, it, vi } from "vitest";
import { applyContactStatus, matchesContactStatus, parseContactStatus, type ContactStatus } from "../contact-status-filter";
const rows = [
  { id: "confirmed", confirmed: true, suppressed: false, health_score: "active" },
  { id: "pending", confirmed: false, suppressed: false, health_score: "cold" },
  { id: "unsub", confirmed: true, suppressed: true, suppressed_reason: "unsubscribe", health_score: "at_risk" },
  { id: "bounce", confirmed: false, suppressed: true, suppressed_reason: "bounce", health_score: "cold" },
  { id: "unknown", confirmed: null, suppressed: null, health_score: null },
];
describe("contact status parity", () => {
  const cases: Array<[ContactStatus, string[]]> = [
    ["confirmed", ["confirmed"]], ["pending", ["pending"]], ["unsubscribed", ["unsub"]],
    ["suppressed", ["unsub", "bounce"]], ["active", ["confirmed"]], ["at_risk", ["unsub"]],
    ["cold", ["pending", "bounce"]], [null, rows.map(r => r.id)],
  ];
  it.each(cases)("applies the same %s predicate in all query shapes", (status, expected) => {
    expect(rows.filter(r => matchesContactStatus(r, status)).map(r => r.id)).toEqual(expected);
    for (const relation of [undefined, "subscriber"]) {
      const q = { eq: vi.fn() }; q.eq.mockReturnValue(q);
      applyContactStatus(q, status, relation);
      expect(rows.filter(r => q.eq.mock.calls.every(([key, value]) => r[key.split(".").at(-1) as keyof typeof r] === value)).map(r => r.id)).toEqual(expected);
      if (relation) expect(q.eq.mock.calls.every(([key]) => key.startsWith("subscriber."))).toBe(true);
    }
  });
  it.each(["status=typo", "status=", "status=confirmed&status=pending"])("rejects invalid or repeated status: %s", (query) => {
    expect(() => parseContactStatus(new URLSearchParams(query))).toThrow();
  });
});
