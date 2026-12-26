import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

it.each([
  ["google", "https://accounts.google.com/o/oauth2/v2/auth"],
  ["github", "https://github.com/login/oauth/authorize"],
])("starts %s login with its registered client and callback", async (provider, endpoint) => {
  vi.stubEnv("API_URL", "https://api.example.invalid");
  vi.stubEnv("GOOGLE_CLIENT_ID", "google-test");
  vi.stubEnv("GITHUB_CLIENT_ID", "github-test");
  const route = provider === "google"
    ? await import("../../../app/api/auth/oauth/google/route")
    : await import("../../../app/api/auth/oauth/github/route");
  const response = await route.GET();
  const url = new URL(response.headers.get("location")!);
  expect(url.origin + url.pathname).toBe(endpoint);
  expect(url.searchParams.getAll("client_id")).toEqual([provider + "-test"]);
  expect(url.searchParams.has("workspace_id")).toBe(false);
  expect(url.searchParams.get("redirect_uri")).toBe(
    "https://api.example.invalid/api/auth/oauth/" + provider + "/callback"
  );
  expect(url.searchParams.get("state")).toBeTruthy();
  expect(response.headers.get("set-cookie")).toContain("oauth_state=");
});
