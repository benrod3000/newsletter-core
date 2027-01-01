import { describe, expect, it, vi } from "vitest";
import { resolveFormLocation, applyDeviceLocationSetting } from "./form-location";

const ipGeo = { latitude: 40, longitude: -105, postal_code: "80301", country: "US", region: "Colorado", city: "Boulder" };

describe("capture form location", () => {
  it("does not look up or accept automatic location when disabled", async () => {
    const lookup = vi.fn(async () => ipGeo);
    const result = await resolveFormLocation(false, { device_location_consent: true, browser_latitude: 10, browser_longitude: 20, postal_code: "92024" }, lookup);
    expect(lookup).not.toHaveBeenCalled();
    expect(result.locationSource).toBe("disabled");
    expect(result.submission).toEqual({ latitude: null, longitude: null, postal_code: null, country: null, region: null, city: null });
    expect(result.contact.postal_code).toBe("92024");
    expect(result.contact.latitude).toBeNull();
  });

  it.each([undefined, false, "true", 1])("ignores device coordinates without boolean consent (%s)", async consent => {
    const result = await resolveFormLocation(true, {
      device_location_consent: consent, browser_latitude: 10, browser_longitude: 20,
    }, async () => ipGeo);
    expect(result.locationSource).toBe("ip_estimate");
    expect(result.submission.latitude).toBe(40);
    expect(result.contact.longitude).toBe(-105);
  });

  it("keeps a typed postal code separate from inferred submission coordinates", async () => {
    const result = await resolveFormLocation(true, { postal_code: "92024" }, async () => ipGeo);
    expect(result.contact.postal_code).toBe("92024");
    expect(result.contact.latitude).toBeNull();
    expect(result.contact.city).toBeNull();
    expect(result.submission.postal_code).toBe("80301");
    expect(result.submission.latitude).toBe(40);
    expect(result.locationSource).toBe("ip_estimate");
  });

  it("accepts a valid coordinate pair including zero without IP lookup", async () => {
    const lookup = vi.fn(async () => ipGeo);
    const result = await resolveFormLocation(true, { device_location_consent: true, browser_latitude: 0, browser_longitude: 0 }, lookup);
    expect(result.locationSource).toBe("browser_reported");
    expect(result.contact.latitude).toBe(0);
    expect(result.contact.longitude).toBe(0);
    expect(result.contact.postal_code).toBeNull();
    expect(lookup).not.toHaveBeenCalled();
  });

  it("never combines half a browser coordinate with an IP coordinate", async () => {
    const result = await resolveFormLocation(true, { device_location_consent: true, browser_latitude: 20 }, async () => ipGeo);
    expect(result.submission.latitude).toBe(40);
    expect(result.submission.longitude).toBe(-105);
  });

  it("rejects out-of-range coordinates", async () => {
    const result = await resolveFormLocation(true, { device_location_consent: true, browser_latitude: 91, browser_longitude: 181 }, async () => null);
    expect(result.contact.latitude).toBeNull();
    expect(result.contact.longitude).toBeNull();
    expect(result.locationSource).toBe("unavailable");
  });
});

it("ignores stale device coordinates in IP-only mode, including for retries", async () => {
  const body = { device_location_consent: true, browser_latitude: 10, browser_longitude: 20 };
  applyDeviceLocationSetting({device_location:{enabled:false}},body);
  expect(body).toEqual({});
  const result = await resolveFormLocation(true,body,async () => ipGeo);
  expect(result.locationSource).toBe("ip_estimate");
  expect(result.contact).toMatchObject(ipGeo);
});

it("leaves legacy location settings and explicit visitor consent intact", async () => {
  const body = { device_location_consent: true, browser_latitude: 10, browser_longitude: 20 };
  applyDeviceLocationSetting({},body);
  expect((await resolveFormLocation(true, body, async () => ipGeo)).locationSource).toBe("browser_reported");
});
