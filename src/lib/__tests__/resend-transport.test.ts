import { beforeEach, describe, expect, it, vi } from "vitest";
import { ResendTransport } from "../email/resend";

const send = vi.hoisted(() => vi.fn());
vi.mock("resend", () => ({
  Resend: class {
    emails = { send };
  },
}));

const base = { from: "sender@example.org", to: "a@example.org", subject: "Hello", text: "Hello" };
const url = "https://example.org/api/unsubscribe?token=recipient-a";

describe("Resend delivery", () => {
  beforeEach(() => {
    send.mockReset().mockResolvedValue({ data: { id: "accepted" } });
  });

  it("sends one-click headers even without custom headers", async () => {
    const transport = new ResendTransport("test");
    await transport.send({ ...base, listUnsubscribe: url, idempotencyKey: "delivery-a" });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith({
      ...base, to: [base.to],
      headers: {
        "List-Unsubscribe": `<${url}>`,
        "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
      },
    }, { idempotencyKey: "delivery-a" });
  });

  it("overrides conflicting header names without mutating shared headers", async () => {
    const headers = Object.freeze({
      "X-Trace": "keep",
      "list-unsubscribe": "<wrong>",
      "LIST-Unsubscribe-Post": "wrong",
    });
    await new ResendTransport("test").send({ ...base, listUnsubscribe: url, headers });
    expect(send.mock.calls[0][0].headers).toEqual({
      "X-Trace": "keep",
      "List-Unsubscribe": `<${url}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    });
    expect(headers["list-unsubscribe"]).toBe("<wrong>");
  });

  it("does not leak recipient headers into a subsequent transactional message", async () => {
    const transport = new ResendTransport("test");
    await transport.send({ ...base, listUnsubscribe: url });
    await transport.send({ ...base, to: "b@example.org", headers: { "X-Trace": "keep" } });
    expect(send.mock.calls[1][0].headers).toEqual({ "X-Trace": "keep" });
  });
});
