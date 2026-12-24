# Privacy erasure release gate

The legacy administrator DELETE endpoint is not yet an atomic erasure workflow.
Do not treat the current draft as a complete compliance solution.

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

## Open decisions

Retention periods, legal basis for minimal suppression identifiers, provider-side deletion, historical audit redaction, and handling of active sends require explicit policy review. No production migration or destructive cleanup is authorized by this document.

## Download boundary (release candidate)

Both download routes require owner access. Legacy export and deletion require an owner and honor any signed workspace restriction. Unscoped global owners retain access across workspaces. The workspace owner download covers linked contact records only; the legacy admin download covers contact and campaign events only. Neither is a complete subject-access response. Explicit column selections exclude confirmation and unsubscribe tokens; unreviewed event URLs/metadata and full referrer/landing URLs are omitted because they may contain unrelated identifiers or secrets. Known network geography is projected from JSON; raw subject IP and user agent remain in this authorized export. Notes and other entered text may contain third-party information and still require review before forwarding. A separately verified, scoped process is needed to locate detached rows, review excluded fields and other records, resolve changed addresses and produce a complete response when appropriate. Do not match detached records by unverified email alone. The retention rules and non-atomic deletion sequence remain unchanged.


## Transaction proof

scripts/sql/test-contact-erasure.sql creates a temporary service-only prototype inside a rolled-back CI transaction. It exercises workspace scoping, suppression refusal, audit failure rollback, event redaction and repeated deletion. It refuses existing delivery rows. This check cannot prevent concurrent enqueue because the original recipient table has no subscriber foreign key. Coordinate enqueue and dispatch before adoption. No application route calls this function.
