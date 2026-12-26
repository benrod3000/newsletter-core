// Routing rehearsal only. Never exchange a code or issue a session here.
export function GET(request: Request) {
  const { origin, searchParams } = new URL(request.url);
  const enabled = process.env.WORDPRESS_LINK_PREFLIGHT === "true"
    && origin === process.env.WORDPRESS_LINK_ORIGIN
    && origin.startsWith("https://");
  const cancelled = enabled
    && searchParams.getAll("error").length === 1
    && searchParams.get("error") === "access_denied"
    && !searchParams.has("code")
    && searchParams.getAll("state").length === 1
    && /^[a-f0-9]{64}$/.test(searchParams.get("state") ?? "");

  return Response.json({ status: cancelled ? "cancelled" : "disabled" }, {
    status: cancelled ? 200 : 404,
    headers: {
      "Cache-Control": "private, no-store",
      "Referrer-Policy": "no-referrer",
    },
  });
}
