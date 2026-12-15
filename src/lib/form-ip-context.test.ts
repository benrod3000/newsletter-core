import { describe, expect, it } from "vitest";
import { readFormIpContext, formIpSnapshot } from "./form-ip-context";

describe("form IP context", () => {
  it("keeps a separate network snapshot and omits the raw IP from it", () => {
    const snapshot = formIpSnapshot(readFormIpContext(new Headers({
      "x-vercel-forwarded-for": "198.51.100.1",
      "x-vercel-ip-country": "US", "x-vercel-ip-continent": "NA",
      "x-vercel-ip-latitude": "32.7", "x-vercel-ip-longitude": "-117.1",
    })));
    expect(snapshot).toMatchObject({ country: "US", continent: "NA", latitude: 32.7, longitude: -117.1 });
    expect(snapshot).not.toHaveProperty("ipAddress");
    expect(formIpSnapshot(null)).toBeNull();
    expect(formIpSnapshot(readFormIpContext(new Headers({ "x-vercel-forwarded-for": "198.51.100.1" })))).toBeNull();
  });
  it("reads detailed context including IPv6, percent-encoded city and zero coordinates", () => {
    const got = readFormIpContext(new Headers({
      "x-vercel-forwarded-for": "2001:db8::1",
      "x-vercel-ip-country": "US", "x-vercel-ip-country-region": "CA",
      "x-vercel-ip-city": "San%20Diego", "x-vercel-ip-postal-code": "92101",
      "x-vercel-ip-latitude": "0", "x-vercel-ip-longitude": "0",
      "x-vercel-ip-timezone": "America/Los_Angeles", "x-vercel-ip-continent": "NA",
    }));
    expect(got).toEqual({ ipAddress: "2001:db8::1", continent: "NA", location: {
      latitude: 0, longitude: 0, country: "US", region: "CA", city: "San Diego",
      postal_code: "92101", timezone: "America/Los_Angeles",
    } });
  });
  it("does not accept arbitrary forwarding or malformed IP values", () => {
    expect(readFormIpContext(new Headers({ "x-forwarded-for": "198.51.100.1", "x-vercel-ip-city": "Pretend" })).location).toBeNull();
    expect(readFormIpContext(new Headers({ "x-vercel-forwarded-for": "unknown" })).ipAddress).toBeNull();
  });
  it("keeps available text fields without inventing coordinates", () => {
    const got = readFormIpContext(new Headers({ "x-vercel-forwarded-for": "198.51.100.1", "x-vercel-ip-latitude": "91", "x-vercel-ip-longitude": "-117", "x-vercel-ip-city": "San%20Diego" }));
    expect(got.location).toMatchObject({ latitude: null, longitude: null, city: "San Diego" });
  });
});
