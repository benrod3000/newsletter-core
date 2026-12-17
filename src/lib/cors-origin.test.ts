import { describe, expect, it } from "vitest";
import { corsOrigin } from "./cors-origin";

const preview = "https://newsletter-qm3xmqre8-benrod3000s-projects.vercel.app";
const prod = "https://newsletter.brod3000.com";
describe("explicit preview CORS origin", () => {
  it("preserves existing origins and denies unconfigured preview origins", () => {
    expect(corsOrigin(prod, "/api/auth/token")).toBe(prod);
    expect(corsOrigin("http://localhost:5173", "/api/auth/token")).toBe("http://localhost:5173");
    expect(corsOrigin(preview, "/api/auth/token")).toBe(prod);
    expect(corsOrigin(null, "/api/auth/token", preview)).toBe(prod);
  });
  it("allows only the exact configured preview for ordinary API requests", () => {
    expect(corsOrigin(preview, "/api/auth/token", preview)).toBe(preview);
    expect(corsOrigin(preview, "/api/clients/example/subscribers", preview)).toBe(preview);
    expect(corsOrigin(preview.replace("qm3xmqre8", "other"), "/api/auth/token", preview)).toBe(prod);
  });
  it("does not extend admin, cron or document access", () => {
    for (const path of ["/api/admin", "/api/admin/clients", "/api/cron/send", "/admin", "/dashboard"]) {
      expect(corsOrigin(preview, path, preview)).toBe(prod);
    }
  });
  it("rejects wildcard, path, insecure and unrelated origins", () => {
    for (const value of ["*", preview+"/", preview+"/path", preview.replace("https:", "http:"), "https://example.com", "https://newsletter-x-benrod3000s-projects.vercel.app.example.com"]) {
      expect(corsOrigin(value, "/api/auth/token", value)).toBe(prod);
    }
  });
});
