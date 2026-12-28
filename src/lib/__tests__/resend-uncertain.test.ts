import { afterEach, expect, test, vi } from "vitest";
import { ResendTransport } from "../email/resend";

afterEach(() => { vi.unstubAllGlobals(); });

const message = {
  from: "sender@example.invalid", to: "recipient@example.invalid",
  subject: "Presale", text: "Doors at seven", idempotencyKey: "campaign/job/contact",
};

test("a lost response keeps the same Resend key on retry", async () => {
  const request = vi.fn<typeof fetch>()
    .mockRejectedValueOnce(new TypeError("Connection lost"))
    .mockResolvedValueOnce(Response.json({ id: "receipt" }));
  vi.stubGlobal("fetch", request);
  const transport = new ResendTransport("fixture");
  expect(await transport.send(message)).toMatchObject({
    success: false, error: { code: "NETWORK_ERROR", retryable: true },
  });
  expect(await transport.send(message)).toMatchObject({ success: true, messageId: "receipt" });
  expect(request).toHaveBeenCalledTimes(2);
  for (const [, init] of request.mock.calls) {
    expect(new Headers(init?.headers).get("Idempotency-Key")).toBe(message.idempotencyKey);
  }
});

test.each([[408, true], [502, true], [400, false]] as const)(
  "unreadable HTTP %i response has the expected retry policy", async (status, retryable) => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("invalid JSON", { status })));
    expect(await new ResendTransport("fixture").send(message)).toMatchObject({
      success: false, error: { retryable },
    });
  },
);

test("an unkeyed connection loss cannot trigger fallback", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("Connection lost"); }));
  expect(await new ResendTransport("fixture").send({ ...message, idempotencyKey: undefined }))
    .toMatchObject({ success: false, error: { retryable: false } });
});
