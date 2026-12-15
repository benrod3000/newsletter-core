/**
 * Form location is explicit and optional. Postal code and current-device
 * coordinates describe different things: prefer the configured declared field.
 * No IP lookup, and no client-provided coordinates without explicit consent.
 */
export function resolveFormLocation(
  collectLocation: boolean,
  fields: unknown,
  body: { postal_code?: unknown; location_consent?: unknown; browser_latitude?: unknown; browser_longitude?: unknown },
): { postalCode: string | null; latitude: number | null; longitude: number | null } {
  const empty = { postalCode: null, latitude: null, longitude: null };
  const configured = fields && typeof fields === "object" && !Array.isArray(fields)
    && Object.prototype.hasOwnProperty.call(fields, "postal_code");
  if (configured && typeof body.postal_code === "string" && body.postal_code.trim()) {
    return { ...empty, postalCode: body.postal_code.trim().slice(0, 20) };
  }
  if (!collectLocation || body.location_consent !== true) return empty;
  const lat = body.browser_latitude;
  const lng = body.browser_longitude;
  if (typeof lat !== "number" || typeof lng !== "number" || !Number.isFinite(lat) || !Number.isFinite(lng)
      || Math.abs(lat) > 90 || Math.abs(lng) > 180) return empty;
  return { postalCode: null, latitude: lat, longitude: lng };
}
