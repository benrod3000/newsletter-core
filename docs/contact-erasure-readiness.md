# Contact erasure readiness

**Decision — keep the prototype in disposable CI.** Ordinary removal can retain addresses and activity. Do not describe it as full erasure. Never install the CI fixtures in a customer database.

## What the test covers

The CI runner generates independent Vault secrets. A workspace and normalized email produce a keyed fingerprint. New markers use the highest generation, while imports and explicit reconsent check every generation. The append-only registry holds Vault references and checksums. Missing or unexpected key material stops writes. Treat markers as sensitive, linkable data.

Rotation cannot recreate old fingerprints from a deleted address. Keep the matching historical key while any marker depends on it. Replacing a missing key with new random bytes would lose the match. Restoring the original secret and its reference is essential.

## Before production

1. **Restore drill.** Establish an independently recoverable copy of each key with restricted access. In a separate environment restore the database and key material together. Verify known synthetic old and new markers, outstanding confirmations and rejected imports after recovery. A fresh database connection alone does not test disaster recovery.
2. **Key access.** Review Vault and function permissions. Keep raw secrets and fingerprint lookup out of browser roles, API responses and logs. Measure lookup cost on bulk imports with multiple generations. On key failure, pause affected writes, alert operators without addresses, restore the expected generation and verify both negative and positive fixtures before resuming.
3. **Existing data.** Audit case and whitespace collisions per workspace before adding the normalized index. Resolve ambiguous matches without merging consent. Test migration, rollback and concurrent writes against an isolated production-shaped copy. Keep suppression enforcement in place if the UI is rolled back.
4. **Erasure scope.** Require authorized owner action, record a minimal audit, and keep active jobs, uncertain outcomes, non-unsubscribe suppression and ambiguous ownership in review. Check detached events, free text, prior exports, external provider records, backups and any late webhook that might reintroduce identifiers. Document what remains and for how long.
5. **Rejoining.** The SQL challenge simulates a confirmation. Build a rate-limited request flow with a neutral response, safe token handling and explicit confirmation by POST. Do not lift suppression on link previews, imports or an ordinary form submission. Validate email-only permission and replay handling in a browser with simulated delivery.
6. **Operations.** Test user-visible outcomes for mixed CSV imports and unavailable keys. Confirm that a protected row cannot undo unrelated imports without a clear result. Rehearse key compromise and define how outstanding challenges are invalidated.

Release only after reviewing the above evidence. No production migration, key provisioning or external deletion is part of these tests.
