import { describe, expect, it } from "vitest";
import { parseCoordinateFilter, matchesCoordinateFilter } from "../contact-coordinate-filter";

describe("saved coordinate filters", () => {
  it("accepts only a single explicit source or the default", () => {
    expect(parseCoordinateFilter(new URLSearchParams())).toBe("all");
    expect(parseCoordinateFilter(new URLSearchParams("coordinate_source=ip_estimate"))).toBe("ip_estimate");
    expect(() => parseCoordinateFilter(new URLSearchParams("coordinate_source=precise"))).toThrow();
    expect(() => parseCoordinateFilter(new URLSearchParams("coordinate_source=unknown&coordinate_source=all"))).toThrow();
  });
  it("distinguishes actual zero coordinates, historical points and missing locations", () => {
    const rows = [
      { latitude: 0, longitude: 0, coordinate_source: "ip_estimate" },
      { latitude: 1, longitude: 2, coordinate_source: "browser_reported" },
      { latitude: 33, longitude: -117, coordinate_source: null },
      { latitude: null, longitude: null, coordinate_source: null },
      { latitude: 91, longitude: 0, coordinate_source: null },
    ];
    expect(rows.filter(r => matchesCoordinateFilter(r, "ip_estimate"))).toEqual([rows[0]]);
    expect(rows.filter(r => matchesCoordinateFilter(r, "browser_reported"))).toEqual([rows[1]]);
    expect(rows.filter(r => matchesCoordinateFilter(r, "unknown"))).toEqual([rows[2]]);
    expect(rows.filter(r => matchesCoordinateFilter(r, "missing"))).toEqual(rows.slice(3));
  });
});
