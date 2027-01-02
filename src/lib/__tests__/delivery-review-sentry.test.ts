import { afterAll, expect, test, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { NextRequest } from "next/server";
import type { Event as SentryEvent } from "@sentry/nextjs";

// Exercise the route with no real database, send queue or provider.
const fake = vi.hoisted(() => ({ scan: vi.fn(), events: [] as SentryEvent[], drain: vi.fn() }));

vi.mock("@/lib/supabase", () => ({
  getSupabaseClient: () => ({
    from(name: string) {
      if (!["campaigns", "campaign_jobs", "campaign_job_recipients"].includes(name)) throw new Error("Unexpected table");
      return {
        select() { return this; },
        eq() { return this; },
        lt() { return this; },
        order() { return this; },
        limit() { return Promise.resolve({ data: [], error: null }); },
        abortSignal: fake.scan,
      };
    },
  }),
}));
vi.mock("@/lib/send-queue", () => ({ drainCampaignJob: fake.drain }));
vi.mock("@/lib/email/dispatcher", () => ({ buildDispatcherConfig: vi.fn() }));

// Run the real config, logger, scope and SDK. Keep the last hop in memory.
vi.mock("@sentry/nextjs", () => {
  // Load the full server module, including the Node functions re-exported by Next.js.
  const sdk: typeof import("@sentry/nextjs") = createRequire(import.meta.url)("@sentry/nextjs");
  return {
    ...sdk,
    init: (options: Parameters<typeof sdk.init>[0]) => sdk.init({
      ...options,
      transport: (): ReturnType<typeof sdk.createTransport> => ({
        send: async envelope => {
          for (const [header, payload] of envelope[1]) {
            if (header.type === "event") fake.events.push(payload as SentryEvent);
          }
          return { statusCode: 200 };
        },
        flush: async () => true,
      }),
    }),
  };
});

const cron = randomUUID();
const privateError = `${randomUUID()}@example.invalid`;
vi.stubEnv("SENTRY_DSN", "https://local@example.invalid/1");
vi.stubEnv("CRON_SECRET", cron);
vi.stubEnv("VERCEL_ENV", "test");
const Sentry = await import("@sentry/nextjs");
await import("../../../sentry.server.config.js");
const { GET } = await import("../../../app/api/admin/campaigns/recover/route");

afterAll(async () => {
  await Sentry.close(2000);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

test("delivery review sends only actionable aggregate alerts through the server SDK", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const check = async (expected: number | null) => {
    const req = new NextRequest("https://example.invalid/api/admin/campaigns/recover", {
      headers: { authorization: `Bearer ${cron}` },
    });
    const res = await GET(req);
    expect(res.status).toBe(200);
    expect((await res.json()).data.pendingReview).toBe(expected);
    await Sentry.flush(2000);
  };

  fake.scan.mockResolvedValueOnce({ count: 0, error: null });
  await check(0);
  expect(fake.events).toHaveLength(0);

  fake.scan.mockResolvedValueOnce({ count: 8, error: null });
  await check(8);
  expect(fake.events).toHaveLength(1);

  fake.scan.mockRejectedValueOnce(new Error(privateError));
  await check(null);
  expect(fake.events).toHaveLength(2);
  expect(fake.drain).not.toHaveBeenCalled();

  for (const event of fake.events) {
    expect(event.tags?.op).toBe("recover.deliveryReview");
    expect(event.environment).toBe("test");
    expect(event.level).toBe("error");
    expect(JSON.stringify(event)).not.toContain(privateError);
    expect(JSON.stringify(event)).not.toContain(cron);
  }
  expect(fake.events[0].exception?.values?.[0].value).toBe("Stale dispatches require provider review");
  expect(fake.events[0].extra).toEqual({ scope: "recover.deliveryReview", count: 8 });
  expect(fake.events[1].exception?.values?.[0].value).toBe("Delivery review count unavailable");
  expect(fake.events[1].extra).toEqual({ scope: "recover.deliveryReview" });
});
