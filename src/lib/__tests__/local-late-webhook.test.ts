import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { NextRequest } from "next/server";
import { expect, test, vi } from "vitest";
import { getSupabaseClient } from "../supabase";
import { POST } from "../../../app/api/webhooks/sendgrid/route";

// Uses the committed, redacted campaign left by scripts/test-contact-erasure.py.
test.runIf(process.env.RC_LOCAL_ERASURE === "1")("signed retries after erasure leave no identifying history and a current withdrawal applies once", async () => {
  expect(process.env.GITHUB_ACTIONS).toBe("true");
  expect(process.env.SUPABASE_URL).toMatch(/^http:\/\/(127\.0\.0\.1|localhost):\d+$/);
  const db = getSupabaseClient();
  const workspace = "f0000000-0000-4000-8000-000000000002";
  const original = "f0000000-0000-4000-8000-000000000003";
  const campaign = "f0000000-0000-4000-8000-000000000004";
  const email = "ci-webhook@example.invalid";
  const id = randomUUID();
  const now = Math.floor(Date.now() / 1000);
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  vi.stubEnv("SENDGRID_WEBHOOK_PUBLIC_KEY", publicKey.export({ format: "der", type: "spki" }).toString("base64"));
  vi.stubEnv("SENDGRID_ATOMIC_EVENTS", "true");

  async function deliver(events: object[]) {
    const body = JSON.stringify(events);
    const signedAt = String(Math.floor(Date.now() / 1000));
    const signature = sign("sha256", Buffer.from(signedAt + body), privateKey).toString("base64");
    const response = await POST(new NextRequest("https://example.invalid/api/webhooks/sendgrid", {
      method: "POST", body, headers: {
        "x-twilio-email-event-webhook-timestamp": signedAt,
        "x-twilio-email-event-webhook-signature": signature,
      },
    }));
    expect(response.status).toBe(200);
    return response.json();
  }
  async function history() {
    const { data } = await db.from("campaign_events").select("subscriber_id,email,event_type,metadata")
      .eq("workspace_id", workspace).eq("campaign_id", campaign).throwOnError();
    return data;
  }
  async function permission() {
    const { data } = await db.from("subscribers").select("consent_email_marketing,suppressed")
      .eq("workspace_id", workspace).eq("id", id).single().throwOnError();
    return data;
  }

  const redacted = await history();
  expect(redacted).toContainEqual(expect.objectContaining({
    subscriber_id: null, email: "deleted@redacted.local", metadata: { gdpr_erased: true },
  }));
  const { data: previous } = await db.from("subscribers").select("id").eq("id", original).throwOnError();
  expect(previous).toEqual([]);
  const late = { email, campaign_id: campaign, event: "unsubscribe", timestamp: now - 86400, sg_event_id: randomUUID() };
  expect(await deliver([late])).toMatchObject({ processed: 0, skipped: 1 });
  await db.from("subscribers").insert({
    id, workspace_id: workspace, email, created_at: new Date((now - 7200) * 1000).toISOString(),
    consented_at: new Date((now - 3600) * 1000).toISOString(),
    confirmed: true, consent_email_marketing: true, suppressed: false,
  }).throwOnError();

  const obsolete = { ...late, subscriber_id: original, sg_event_id: randomUUID() };
  expect(await deliver([obsolete, late, late])).toMatchObject({ processed: 0, skipped: 3 });
  // The action happened after the new signup, but the message names the erased recipient.
  const oldMessage = { ...obsolete, timestamp: now, sg_event_id: randomUUID() };
  expect(await deliver([oldMessage, oldMessage])).toMatchObject({ processed: 0, skipped: 2 });
  expect(await history()).toEqual(redacted);
  expect(await permission()).toEqual({ consent_email_marketing: true, suppressed: false });

  const current = { ...late, timestamp: now, sg_event_id: randomUUID() };
  expect(await deliver([late, current, current])).toMatchObject({ processed: 1, skipped: 2 });
  expect(await permission()).toEqual({ consent_email_marketing: false, suppressed: true });
  const after = await history();
  expect(after).toHaveLength(redacted.length + 1);
  expect(after).toEqual(expect.arrayContaining([...redacted, expect.objectContaining({
    subscriber_id: id, email, event_type: "unsubscribe",
  })]));
}, 30000);
