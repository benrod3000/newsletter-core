type Coordinates = { latitude: number | null; longitude: number | null };
type Location = Coordinates & { postal_code: string | null; country: string | null; region: string | null; city: string | null; timezone?: string | null };

function coordinates(lat: unknown, lng: unknown): Coordinates | null {
  return typeof lat === "number" && Number.isFinite(lat) && Math.abs(lat) <= 90 &&
    typeof lng === "number" && Number.isFinite(lng) && Math.abs(lng) <= 180
    ? { latitude: lat, longitude: lng } : null;
}

const emptyLocation = (): Location => ({
  latitude: null, longitude: null, postal_code: null, country: null, region: null, city: null,
});

/** A declared postal code describes a contact, not necessarily where they submitted.
 * Keep those meanings separate until the declared code can be geocoded independently.
 */
export async function resolveFormLocation(
  collectLocation: boolean,
  body: { device_location_consent?: unknown; postal_code?: unknown; browser_latitude?: unknown; browser_longitude?: unknown },
  lookupIp: () => Promise<Location | null>
) {
  const declaredPostal = typeof body.postal_code === "string"
    ? body.postal_code.trim().slice(0, 20) || null : null;
  const submission = emptyLocation();
  let locationSource: "disabled" | "unavailable" | "browser_reported" | "ip_estimate" = collectLocation === true ? "unavailable" : "disabled";
  if (collectLocation === true) {
    const browser = body.device_location_consent === true
      ? coordinates(body.browser_latitude, body.browser_longitude) : null;
    if (browser) {
      Object.assign(submission, browser);
      locationSource = "browser_reported";
    } else {
      const ipGeo = await lookupIp();
      if (ipGeo) {
        const point = coordinates(ipGeo.latitude, ipGeo.longitude);
        if (point) Object.assign(submission, point);
        submission.postal_code = ipGeo.postal_code;
        submission.country = ipGeo.country;
        submission.region = ipGeo.region;
        submission.city = ipGeo.city;
        if (ipGeo.timezone) submission.timezone = ipGeo.timezone;
        if (Object.values(submission).some(value => value !== null)) locationSource = "ip_estimate";
      }
    }
  }
  const contact = declaredPostal
    ? { ...emptyLocation(), postal_code: declaredPostal }
    : { ...submission };
  return { submission, contact, locationSource };
}

/** Remove device data before resolving the location or fingerprinting a retry. */
export function applyDeviceLocationSetting(fields: unknown, body: {
  device_location_consent?: boolean; browser_latitude?: number; browser_longitude?: number
}) {
  const setting = (fields as { device_location?: { enabled?: boolean } } | null)?.device_location;
  if (setting?.enabled === false) {
    delete body.device_location_consent;
    delete body.browser_latitude;
    delete body.browser_longitude;
  }
}
