# SendGrid notifications and contact history

A signed envelope can arrive today with an unsubscribe from Monday. Verify the envelope using the request time. Use Monday’s event time to decide which contact could have made that choice.

## Current path

The [handler](../app/api/webhooks/sendgrid/route.ts) requires webhook authentication. A public key takes precedence over a shared secret. Without either, it stops before processing any events. A verified event needs a campaign or contact ID. An address alone cannot identify a workspace. An explicit old ID cannot fall back to an address match.

With `SENDGRID_ATOMIC_EVENTS=true`, the handler skips events that predate the matched contact. A retry repeats the same check without creating a receipt. For other events it invokes [process_provider_suppression](../supabase/migrations/20270101194017_skip_pre_signup_provider_receipts.sql). The updated function locks the matching contact and checks creation time again. Earlier events return `stale` on each attempt without writing a receipt. An event at or after signup gets a receipt even if no campaign was supplied.

- A duplicate receipt leaves consent unchanged.
- An event older than a later opt-in on the same contact can still leave a receipt. It cannot reverse that newer opt-in.
- A current unsubscribe revokes marketing consent, even if the person was already suppressed. Existing complaint or bounce suppression stays in place.
- A failed transaction rolls back the receipt and suppression together. The handler returns HTTP 503 so the provider can retry.

The legacy path uses separate writes. It omits campaign history for events older than the contact but keeps its existing suppression behavior. Do not assume it has the atomic path’s retry or consent guarantees.

## Evidence and release limits

The [signed fixture](../src/lib/__tests__/local-late-webhook.test.ts) uses temporary keys and a disposable database. The [database tests](../scripts/sql/test-atomic-provider-full-schema.sql) check duplicates, consent changes and campaignless events. Neither proves that a live provider is connected.

Keep [erasure under review](contact-erasure-readiness.md). Receipts can contain an address. Check that the database migration is installed before relying on direct calls. Older versions can save an address before checking the event time. Review retained copies and verify actual provider retry timing before relying on this for live requests.
