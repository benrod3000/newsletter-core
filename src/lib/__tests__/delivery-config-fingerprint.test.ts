import { describe, it, expect } from "vitest";
import { deliveryConfigFingerprint } from "../delivery-config-fingerprint";

describe("delivery configuration fingerprint", () => {
  const config = { provider: "resend", sandbox: false, credentials: { resend: "fake-key", region: "test" } };
  it("is stable across credential property order", () => {
    expect(deliveryConfigFingerprint(config)).toBe(deliveryConfigFingerprint({ ...config, credentials: { region: "test", resend: "fake-key" } }));
  });
  it("changes when credentials, provider or sandbox change", () => {
    for (const changed of [{ ...config, credentials: { resend: "other-key" } }, { ...config, provider: "sendgrid" }, { ...config, sandbox: true }]) {
      expect(deliveryConfigFingerprint(changed)).not.toBe(deliveryConfigFingerprint(config));
    }
  });
});
