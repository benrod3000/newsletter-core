import { generateKeyPairSync, sign } from "node:crypto";
import { describe, it, expect } from "vitest";
import { verifySendGridSignature } from "../email/sendgrid-signature";
const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const key = publicKey.export({format:"der",type:"spki"}).toString("base64");
const body = Buffer.from('[{"event":"bounce"}]');
const timestamp = "1796083200";
const now = Number(timestamp)*1000;
const signature = sign("sha256", Buffer.concat([Buffer.from(timestamp),body]),privateKey).toString("base64");
describe("SendGrid signed requests", () => {
  it("accepts valid exact bytes", () => expect(verifySendGridSignature(key,body,timestamp,signature,now)).toBe(true));
  it("rejects modified payload", () => expect(verifySendGridSignature(key,Buffer.concat([body,Buffer.from(" ")]),timestamp,signature,now)).toBe(false));
  it("rejects stale and future timestamps", () => {
    expect(verifySendGridSignature(key,body,timestamp,signature,now+301000)).toBe(false);
    expect(verifySendGridSignature(key,body,timestamp,signature,now-301000)).toBe(false);
  });
  it("rejects missing signatures and malformed keys", () => {
    expect(verifySendGridSignature(key,body,timestamp,null,now)).toBe(false);
    expect(verifySendGridSignature("invalid",body,timestamp,signature,now)).toBe(false);
  });
});
