import { describe, expect, it } from "vitest";
import { resolveFormLocation } from "../form-location";
const coords = { browser_latitude: 33, browser_longitude: -117, location_consent: true };
const empty = { postalCode: null, latitude: null, longitude: null };
describe("explicit form location", () => {
  it("ignores coordinates when collection is disabled, even if submitted", () => {
    expect(resolveFormLocation(false, {}, coords)).toEqual(empty);
  });
  it("requires explicit device-location consent", () => {
    expect(resolveFormLocation(true, {}, { ...coords, location_consent: false })).toEqual(empty);
    expect(resolveFormLocation(true, {}, { browser_latitude: 33, browser_longitude: -117 })).toEqual(empty);
  });
  it("preserves declared postal code, without mixing in device coordinates", () => {
    expect(resolveFormLocation(true, { postal_code: { required: true } }, { ...coords, postal_code: " 92024 " })).toEqual({ ...empty, postalCode: "92024" });
    expect(resolveFormLocation(false, { postal_code: {} }, { postal_code: "92024" })).toEqual({ ...empty, postalCode: "92024" });
  });
  it("rejects unconfigured postal fields and invalid coordinate pairs", () => {
    expect(resolveFormLocation(false, {}, { postal_code: "92024" })).toEqual(empty);
    for (const browser_latitude of [null, "33", NaN, 91, -91]) expect(resolveFormLocation(true, {}, { ...coords, browser_latitude })).toEqual(empty);
    expect(resolveFormLocation(true, {}, { ...coords, browser_longitude: 181 })).toEqual(empty);
    expect(resolveFormLocation(true, {}, coords)).toEqual({ postalCode: null, latitude: 33, longitude: -117 });
  });
});
