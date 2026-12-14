# Atomic provider event processing — implementation contract

Status: proposed, not deployed. The current SendGrid route validates tenant identity, stores deterministic event IDs and reports write failures, but its two writes are not a transaction.

## Proposed service-role-only RPC

Use a SECURITY INVOKER function, explicit schema qualification and a fixed search_path. Revoke execution from PUBLIC, anon and authenticated; grant only service_role. No direct API permissions for a receipt table. If a receipt table is introduced, enable RLS and restrict grants.

Inputs: verified provider identity, stable provider-event key, workspace UUID, optional campaign UUID, subscriber UUID, normalized address, event kind and occurrence time. Do not persist full webhook payloads or credentials.

Within a single database transaction:
1. Validate event kind, workspace and optional campaign association. Lock the subscriber row matching workspace, ID and email. Reject missing or inconsistent identity; never fall back to email-only.
2. Insert an event receipt with a unique provider/workspace/event key, using ON CONFLICT DO NOTHING RETURNING. A duplicate returns a distinct duplicate result without modifying consent. Campaignless events require receipts too.
3. Check the event occurrence against the subscriber's current consent epoch. Do not revoke a newer explicit opt-in based on an older event; preserve the receipt for reporting. Existing complaint/bounce suppression must not be cleared. An unsubscribe must explicitly revoke email marketing consent, even when the subscriber is already suppressed.
4. For a new applicable event, update suppression and record the attributable campaign event atomically. Any constraint or update failure rolls back the receipt and all writes. Return applied, stale, duplicate or unattributable; unexpected database errors return retryable HTTP 503.
5. Coordinate receipt retention and GDPR erasure. A receipt retained to prevent replay should avoid raw addresses and payload metadata, and retention requires an explicit privacy policy.

## Acceptance tests in a disposable PostgreSQL environment

- Concurrent identical events create one receipt and one event and apply suppression once.
- Replay following a newer opt-in does not re-suppress.
- A first-delivered stale unsubscribe does not overwrite newer consent.
- Injected event insert failure rolls back suppression and receipt; retry succeeds.
- Conflicting campaign, subscriber, workspace or email changes nothing.
- Unsubscribe revokes email marketing consent even on an already suppressed subscriber.
- Campaignless events have durable replay protection.
- anon and authenticated cannot execute the function or access receipts.
- Existing complaint and bounce suppression is preserved.
- Consent revocation and concurrent dispatch share the appropriate lock/revalidation contract.

## Release gates

Generate migration using the repository's migration workflow; reconcile migration ordering with 084/085 and the outstanding privacy changes. Regenerate database types against the disposable schema. Run the full-schema security invariants and concurrency tests before switching the route to the RPC. Deploy schema before API, never the reverse. Validate signed retry timing with provider fixtures before enabling signed mode. Production writes and environment changes are excluded from this draft.
