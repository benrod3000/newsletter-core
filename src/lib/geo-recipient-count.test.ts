import { describe, expect, it } from "vitest";
import { countDistinctRecipients } from "./geo-recipient-count";

describe("geographic recipient union", () => {
  it("deduplicates overlaps", async () => {
    expect(await countDistinctRecipients([["a", "b"], ["b", "c"]], async ids => ids)).toBe(3);
  });
  it("returns zero for no matches", async () => {
    expect(await countDistinctRecipients([1, 2], async () => [])).toBe(0);
  });
  it("rejects a partial result when one area fails", async () => {
    await expect(countDistinctRecipients([1, 2], async area => {
      if (area === 2) throw new Error("Unavailable");
      return ["a"];
    })).rejects.toThrow("Unavailable");
  });
  it("rejects rather than truncates over the preview limit", async () => {
    await expect(countDistinctRecipients([["a", "b"], ["b", "c"]], async ids => ids, 3)).rejects.toThrow("preview limit");
  });
});
