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
