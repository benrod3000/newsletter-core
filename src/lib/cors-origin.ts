const PRODUCTION = "https://newsletter.brod3000.com";
const ALLOWED_ORIGINS = new Set([
  PRODUCTION,
  "http://localhost:5173",
  "http://localhost:4173",
  "https://newsletter-core.vercel.app",
]);

/** A configured preview must be one exact HTTPS origin in the frontend's Vercel namespace. */
function validPreview(value: string | undefined): value is string {
  if (!value) return false;
  return /^https:\/\/newsletter-[a-z0-9-]+-benrod3000s-projects\.vercel\.app$/.test(value);
}

export function corsOrigin(origin: string | null, pathname: string, preview?: string): string {
  if (origin && ALLOWED_ORIGINS.has(origin)) return origin;
  if (origin && origin === preview && validPreview(preview) &&
      pathname.startsWith("/api/") && !pathname.startsWith("/api/admin") &&
      !pathname.startsWith("/api/cron")) return origin;
  return PRODUCTION;
}
