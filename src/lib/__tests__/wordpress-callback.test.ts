import { afterEach, expect, test, vi } from "vitest";
import { GET } from "../../../app/api/auth/oauth/wordpress/callback/route";

const origin = "https://newsletter-core.vercel.app";
const callback = origin + "/api/auth/oauth/wordpress/callback";
const query = "?error=access_denied&state=" + "a".repeat(64);

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

test("registered callback recognizes cancellation only in explicit rehearsal mode", async () => {
  const network = vi.fn();
  vi.stubGlobal("fetch", network);
  vi.stubEnv("WORDPRESS_LINK_ORIGIN", origin);
  vi.stubEnv("WORDPRESS_LINK_PREFLIGHT", undefined);
  expect(GET(new Request(callback + query)).status).toBe(404);
  vi.stubEnv("WORDPRESS_LINK_PREFLIGHT", "true");
  const result = GET(new Request(callback + query));
  expect(result.status).toBe(200);
  expect(await result.json()).toEqual({ status: "cancelled" });
  expect(result.headers.get("cache-control")).toContain("no-store");
  expect(result.headers.get("referrer-policy")).toBe("no-referrer");
  for (const url of [
    callback + query + "&code=fixture",
    callback + query + "&error=access_denied",
    callback + query + "&state=duplicate",
    callback + "?error=access_denied",
    callback + "?code=fixture",
    callback + query.slice(0, -1),
    callback.replace(origin, "https://other.invalid") + query,
  ]) {
    const response = GET(new Request(url));
    expect(response.status).toBe(404);
    expect(response.headers.has("location")).toBe(false);
    expect(await response.json()).toEqual({ status: "disabled" });
  }
  expect(network).not.toHaveBeenCalled();
});
