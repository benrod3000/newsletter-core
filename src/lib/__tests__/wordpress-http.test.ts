import { afterEach, expect, test, vi } from "vitest";
import { wordpressHandler } from "../wordpress-http";

afterEach(() => vi.unstubAllEnvs());

test("all WordPress endpoints stay dark unless explicitly configured on the right origin", async () => {
  const origin = "https://example.invalid";
  const closed = async () => {
    for (const stage of ["start", "callback", "confirm", "exchange"] as const) {
      const res = await wordpressHandler(stage)(new Request(origin, {
        method: ["confirm", "exchange"].includes(stage) ? "POST" : "GET",
      }));
      expect(res.status).toBe(404);
      expect(res.headers.get("cache-control")).toContain("no-store");
      expect(res.headers.has("set-cookie")).toBe(false);
      expect(res.headers.has("location")).toBe(false);
    }
  };
  vi.stubEnv("WORDPRESS_ORIGIN", origin);
  vi.stubEnv("WORDPRESS_CLIENT_ID", "123");
  vi.stubEnv("WORDPRESS_CLIENT_SECRET", "fixture");
  vi.stubEnv("TURNSTILE_SITE_KEY", "fixture");
  vi.stubEnv("TURNSTILE_SECRET_KEY", "fixture");
  vi.stubEnv("SUPABASE_URL", origin);
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "fixture");
  vi.stubEnv("JWT_SECRET", "fixture");
  vi.stubEnv("WORDPRESS_LOGIN_ENABLED", "");
  await closed();
  vi.stubEnv("WORDPRESS_LOGIN_ENABLED", "true");
  vi.stubEnv("ATOMIC_PASSWORD_SIGNUP", "");
  await closed();
  vi.stubEnv("ATOMIC_PASSWORD_SIGNUP", "true");
  vi.stubEnv("WORDPRESS_ORIGIN", "https://other.invalid");
  await closed();
  vi.stubEnv("WORDPRESS_ORIGIN", origin);
  vi.stubEnv("WORDPRESS_API_ORIGIN", "https://api.example.invalid");
  await closed();
  const exchange = wordpressHandler("exchange");
  const url = "https://api.example.invalid/api/auth/oauth/wordpress/exchange";
  const req = (source: string) => new Request(url, {
    method: "POST",
    headers: { origin: source, "content-type": "application/json", "x-forwarded-host": "example.invalid" },
    body: "{}",
  });
  expect((await exchange(req("https://other.invalid"))).status).toBe(403);
  expect((await exchange(new Request(url + "/extra"))).status).toBe(404);
  vi.stubEnv("WORDPRESS_API_ORIGIN", "");
  vi.stubEnv("TURNSTILE_SECRET_KEY", "");
  await closed();
});
