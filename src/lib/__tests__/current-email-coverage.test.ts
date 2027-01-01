import { describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { currentEmailCoverage } from "../current-email-coverage";

function fixture(total: number | null, allowed: number | null, failure = false) {
  const queries: unknown[][] = [];
  const db = {
    from(table: string) {
      const calls: unknown[] = [table];
      queries.push(calls);
      const query = {
        count: queries.length === 1 ? total : allowed,
        error: queries.length === 2 && failure ? { message: "unavailable" } : null,
        select(...args: unknown[]) { calls.push(args); return query; },
        eq(...args: unknown[]) { calls.push(args); return query; },
        not(...args: unknown[]) { calls.push(args); return query; },
        neq(...args: unknown[]) { calls.push(args); return query; },
      };
      return query;
    },
  };
  return { db: db as unknown as SupabaseClient, queries };
}

describe("current email permission coverage", () => {
  it("applies the same workspace and email predicates to both counts", async () => {
    const { db, queries } = fixture(10, 4);
    expect(await currentEmailCoverage(db, "workspace-a")).toEqual({ eligible: 10, permitted: 4 });
    const shared = ["subscribers", ["id", { count: "exact", head: true }],
      ["workspace_id", "workspace-a"], ["confirmed", true], ["suppressed", false],
      ["consent_email_marketing", true], ["email", "is", null], ["email", ""]];
    expect(queries).toEqual([shared, [...shared, ["consent_analytics_tracking", true]]]);
  });
  it.each([[0, 0, 0], [5, 0, 0], [null, 1, null], [5, null, null], [5, 6, null]] as const)(
    "handles %s eligible and %s permitted", async (total, count, expected) => {
      expect(await currentEmailCoverage(fixture(total, count).db, "a"))
        .toEqual({ eligible: total, permitted: expected });
    });
  it("keeps the denominator if the permission count fails", async () => {
    expect(await currentEmailCoverage(fixture(10, 0, true).db, "a"))
      .toEqual({ eligible: 10, permitted: null });
  });
});
