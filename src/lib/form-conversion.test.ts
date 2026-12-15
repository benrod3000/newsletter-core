import { describe, expect, it } from "vitest";
import { formConversionRate } from "./form-conversion";

describe("recorded form conversion", () => {
  it("calculates submissions per recorded load", () => expect(formConversionRate(400, 30)).toBe(7.5));
  it("preserves a measured zero", () => expect(formConversionRate(20, 0)).toBe(0));
  it("leaves missing and zero denominators unavailable", () => {
    expect(formConversionRate(0, 0)).toBeNull();
    expect(formConversionRate(null, 10)).toBeNull();
    expect(formConversionRate(10, null)).toBeNull();
  });
  it("does not hide event anomalies by clamping", () => expect(formConversionRate(10, 15)).toBe(150));
});
