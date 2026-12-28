# Privacy erasure release gate

The legacy administrator DELETE endpoint is not an atomic erasure workflow. The release candidate returns ERASURE_REVIEW_REQUIRED (HTTP 409) without touching records.
Do not treat the current draft as a complete compliance solution.

## Release decision on December 24, 2026

Hold the production erasure workflow. The passing CI prototype uses synthetic data. It is absent from the deployed API.

| Acceptance criterion | Evidence and remaining work |
| --- | --- |
| 1. Workspace isolation | Scoped-owner handler tests and disposable cross-workspace denial pass. Recheck after wiring the RPC. |
| 2. Audit failure | Database rollback passes. The legacy route previously wrote separately; the gate now blocks it before database access. |
| 3. Active sends | Both enqueue lock orders pass. Existing delivery rows require review. Verify every other writer and provider reconciliation before adoption. |
| 4. Repeated deletion | One audit on retry in the prototype. Verify the API response after integration. |
| 5. Retention | Open. Approve record categories, expiry, provider handling and historical audit cleanup before removing anything. |
| 6. Export safety | Explicit fields are tested. Review free text and detached records before releasing an individual response. |
| 7. Reimport | Retained exact matches pass. Mixed-case handling is experimental. Fully erased opt-outs require a policy and a durable suppression mechanism. |

Before release, run the aggregate inventory with authorized visibility, resolve duplicate groups, test the actual application writers against a disposable schema and rerun the seven criteria. No live inventory, deletion, or migration is part of this checklist.

## Required transaction design

- Authorize the actor and verify the subscriber's workspace before mutation.
- Lock the subscriber and coordinate with the delivery worker's durable dispatch marker.
- Retire unsent recipients without retrying ambiguous or already dispatched deliveries.
- Redact campaign event email, URL and metadata.
- Inventory related notes, tags, memberships, automation logs, consent records, provider records and audit records; verify foreign keys and retention obligations.
- Record the successful erasure audit in the same transaction.
- Restrict the transaction RPC to the service role; test unauthorized execution.
- Define suppression retention and reimport behavior before deleting opt-out identifiers.
- Avoid retaining raw erased email in new deletion audits; review historical audits separately.

## Acceptance tests

Use disposable local databases and synthetic contacts only.

1. Cross-workspace requests cannot mutate any record.
2. An injected audit failure rolls back every mutation.
3. Pending recipients cannot be dispatched after erasure; already dispatched requests are reconciled, not resent.
4. Repeated erasure does not create a false success audit.
5. Related records follow the approved retention policy.
6. Exports and erasure do not expose credentials or tracking tokens.
7. Reimport of an erased opt-out follows the approved suppression policy.

See [Email privacy after a restore](email-privacy-recovery.md) for the provider checklist and the stale confirmation rehearsal.

## Open decisions

Retention periods, legal basis for minimal suppression identifiers, provider-side deletion, historical audit redaction, and handling of active sends require explicit policy review. No production migration or destructive cleanup is authorized by this document.

## Download boundary (release candidate)

Both download routes require owner access. Legacy export requires an owner and honors any signed workspace restriction; legacy erasure is blocked for every owner even when scoped. Unscoped global owners retain access across workspaces. The workspace owner download covers linked contact records only; the legacy admin download covers contact and campaign events only. Neither is a complete subject-access response. Explicit column selections exclude confirmation and unsubscribe tokens; unreviewed event URLs/metadata and full referrer/landing URLs are omitted because they may contain unrelated identifiers or secrets. Known network geography is projected from JSON; raw subject IP and user agent remain in this authorized export. Notes and other entered text may contain third-party information and still require review before forwarding. A separately verified, scoped process is needed to locate detached rows, review excluded fields and other records, resolve changed addresses and produce a complete response when appropriate. Do not match detached records by unverified email alone. Previously, legacy deletion required an unsuppressed contact with affirmative email consent. A concurrent withdrawal or failed audit could still leave partial changes. This candidate removes the non-atomic write path and hides the destructive control; ordinary workspace contact removal is unchanged. The transaction prototype below remains separate. A 409 is not completion of a privacy request. Follow the verified intake and operator review in contact-erasure-readiness.md.

## Reimport boundary

Both CSV imports ignore conflicts on workspace and email. The disposable test simulates an attested import of a retained unsubscribe and verifies that enqueue selects nobody. This covers an exact address match only. It cannot protect a record already removed, an address changed on the contact, or a legacy address stored with different casing. Workspace single and bulk deletes and automatic cleanup filter out suppressed rows. Audit consent-only withdrawals separately before adopting a retention rule. Missing consent alone does not establish a prior withdrawal.


## Transaction proof

scripts/test-contact-erasure.py runs the SQL assertions with rollback, then commits synthetic fixtures only in the disposable CI database after type generation. The workflow destroys that database. Never run the fixture on a shared database.

The prototype takes key-share locks in subscriber ID order during enqueue. Erasure takes a conflicting update lock and refuses any existing recipient. Two sessions must actually block each other. Enqueue first should preserve the contact for review. Erasure first should leave zero recipients. The proof covers this enqueue function only. Before adoption review other writers, bulk enqueue performance, historical recipient retention and opt-out preservation. No application route or migration uses this prototype.

## Automatic cleanup

New cleanup audit rows keep workspace and subscriber IDs, system actor, cutoff and reason without copying email. This pre-delete record documents an attempt. Use the separate deleted count for the result. Historical audit data, export logs and the retention period remain under review. No cleanup job is enabled by this change.

## Mixed-case import candidate

The rolled-back test adds a partial unique index on workspace and lower(btrim(email)) for nonblank addresses. It tests an explicit SQL conflict target. Both application imports still use workspace_id,email. Adding only the index could fail a whole import batch. Change both writers together before adoption and review other writers. PostgreSQL btrim removes ordinary spaces here. Check Unicode case and whitespace differences against JavaScript before rollout. Preserve plus addresses and dots.

scripts/sql/contact-email-inventory.sql reports aggregate counts only. A nonzero duplicate group count blocks this index. Review conflicts without merging contacts, transferring consent or discarding opt-outs. The inventory cannot measure addresses erased from all sources. Detached events and old audit addresses alone cannot verify identity or permission. Do not reconstruct contacts from them. For future erasures keep the review gate until retention, scope and renewed opt-in handling are decided.
