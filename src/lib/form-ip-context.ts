import { isIP } from "node:net";

function clean(value: string | null, max: number): string | null {
  if (!value) return null;
  try { value = decodeURIComponent(value); } catch { return null; }
  const trimmed = value.trim();
  return trimmed && !/[\x00-\x1f\x7f]/.test(trimmed) ? trimmed.slice(0, max) : null;
}

function coordinate(raw: string | null, max: number): number | null {
  if (!raw || !raw.trim()) return null;
  const value = Number(raw);
  return Number.isFinite(value) && Math.abs(value) <= max ? value : null;
}

/** Read edge-provided context only. Never trust a submitted IP or make an
 * unencrypted external request. A missing header is not a location of zero. */
export function readFormIpContext(headers: Headers) {
  const observed = headers.get("x-vercel-forwarded-for")?.split(",").at(-1)?.trim() ?? "";
  const ipAddress = isIP(observed) ? observed : null;
  if (!ipAddress) return { ipAddress: null, location: null, continent: null };
  const lat = coordinate(headers.get("x-vercel-ip-latitude"), 90);
  const lng = coordinate(headers.get("x-vercel-ip-longitude"), 180);
  const country = clean(headers.get("x-vercel-ip-country"), 2);
  const continent = clean(headers.get("x-vercel-ip-continent"), 2);
  const location = {
    latitude: lat !== null && lng !== null ? lat : null,
    longitude: lat !== null && lng !== null ? lng : null,
    country: country && /^[A-Z]{2}$/.test(country) ? country : null,
    region: clean(headers.get("x-vercel-ip-country-region"), 3),
    city: clean(headers.get("x-vercel-ip-city"), 120),
    postal_code: clean(headers.get("x-vercel-ip-postal-code"), 20),
    timezone: clean(headers.get("x-vercel-ip-timezone"), 80),
  };
  return { ipAddress, location, continent: continent && /^[A-Z]{2}$/.test(continent) ? continent : null };
}

/** Preserve network geography separately even when a visitor shares device coordinates.
 * Do not duplicate raw IP or retain an empty geography object. */
export function formIpSnapshot(context: ReturnType<typeof readFormIpContext> | null) {
  if (!context?.ipAddress || !context.location) return null;
  const snapshot = { ...context.location, continent: context.continent };
  return Object.values(snapshot).some(value => value !== null) ? snapshot : null;
}
