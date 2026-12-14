import { createPublicKey, verify } from "node:crypto";

export function verifySendGridSignature(publicKey: string, body: Buffer, timestamp: string | null, signature: string | null, now = Date.now()): boolean {
  if (!timestamp || !signature || !/^\d{1,12}$/.test(timestamp)) return false;
  // Reject stale signed requests. Event timestamps themselves may be much older.
  if (Math.abs(now - Number(timestamp) * 1000) > 5 * 60 * 1000) return false;
  try {
    const key = publicKey.includes("-----BEGIN PUBLIC KEY-----")
      ? createPublicKey(publicKey)
      : createPublicKey({ key: Buffer.from(publicKey, "base64"), format: "der", type: "spki" });
    if (key.asymmetricKeyType !== "ec") return false;
    return verify("sha256", Buffer.concat([Buffer.from(timestamp), body]), key, Buffer.from(signature, "base64"));
  } catch {
    return false;
  }
}
