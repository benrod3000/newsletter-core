# Contact erasure readiness

**Decision — keep the prototype in disposable CI.** Ordinary removal can retain addresses and activity. Do not describe it as full erasure. Never install the CI fixtures in a customer database.

## What the test covers

The CI runner generates independent Vault secrets. A workspace and normalized email produce a keyed fingerprint. New markers use the highest generation, while imports and explicit reconsent check every generation. The append-only registry holds Vault references and checksums. Missing or unexpected key material stops writes. Treat markers as sensitive, linkable data.

Rotation cannot recreate old fingerprints from a deleted address. Keep the matching historical key while any marker depends on it. Replacing a missing key with new random bytes would lose the match. Restoring the original secret and its reference is essential.

## Handling a request during the pilot rehearsal

Use synthetic records only. The workspace owner handles intake and a separate reviewer checks scope. Until a reviewer and recovery owner are assigned, leave real requests with the responsible operator for manual review. Do not use the legacy administrator DELETE route as a shortcut. The release candidate blocks every valid owner DELETE with a generic 409, without a contact lookup, mutation, or deletion audit. Ordinary workspace contact removal and verified opt-outs remain separate. A blocked request must remain open until the operator addresses it; it is not evidence of erasure.

1. Record a case reference, workspace, request type, time and assigned operator in the restricted case log. Verify the requester through an established channel and verify the operator's current workspace authority independently. An address in an incoming message alone cannot establish either. Keep raw submissions, links, credentials and message contents out of GitHub.
2. Distinguish unsubscribe, tracking opt-out, access and erasure. Honor a verified opt-out through the existing preferences flow. Check suppression and eligibility without a test send. Do not remove a suppression record to tidy up a list.
3. Check the contact ID, workspace and parent form or campaign together. Compare normalized addresses within that workspace. Check detached submissions, campaign history, delivery outcomes and automation activity. A matching address is a reason to investigate. Never use it alone to attach, disclose or delete a record.
4. Stop on a mismatch, an unowned record, active delivery, uncertain provider result or incomplete inventory. Record the unresolved category and escalate for independent review. Preserve the existing data and avoid retries. Never use another workspace's records to fill a gap.
5. Before returning any export, review free text, URLs and metadata for unrelated people and confirm a secure destination. Before claiming erasure, account separately for prior exports, providers, backup recovery, late events and any retained suppression marker. Identify who owns each follow-up and when it is due. Unknown retention periods remain open.
6. Record the reviewed scope, evidence of verification, outstanding work and outcome. A missing contact row, successful unsubscribe or empty export alone cannot close an erasure case.

### Rehearsal for a request that covers two things

A fan writes, “Take me off the Los Angeles show list and delete everything you have about me.” Think of the guest list and the box office receipts. Crossing a name off the list leaves the receipts in the box office.

After verification, record two outcomes under one case reference.

- **Email permission.** Clarify whether the fan means one list or all marketing. For a verified unsubscribe, use the existing preferences flow and check eligibility without sending a message. Removing one list membership alone cannot establish a global opt-out.
- **Erasure.** Leave this part open. If the admin endpoint returns 409, nothing was erased and no review ticket was created by that call. Assign the case to a reviewer, record the next check-in and account for detached history, providers and backups.

If an authorized owner also needs the legacy contact download, an unconfirmed audit write returns 503 without a file. Check the audit history before retrying. A lost connection can hide a successful write. A successful download covers the contact and linked campaign events only. Review the contents before sharing and keep the file out of the case log.

### What if someone already downloaded the guest list?

An export entry is like a print receipt. It can tell you a copy was requested. It cannot tell you where that copy ended up or whether anyone still has it.

In the restricted case log, assign a reviewer to check prior downloads, their recipients and any approved retention limits. Record the outcome for each copy separately. Preserve the audit trail during review. Never attach a record to the fan based on a matching email alone.

The disposable test pauses for an audit row linked by contact ID even when the email changed or the workspace conflicts. A matching address in the same or an unknown workspace also needs review. A matching address in a different workspace alone stays out of scope. The test leaves all historical rows intact.

For a workspace CSV, look for `subscriber_exported` in the workspace audit log. The [export handler](../app/api/clients/[workspaceId]/subscribers/export/route.ts) records a count, status and file format. A receipt for 200 contacts cannot tell you whether one particular fan was included. Check the original file with its custodian in an approved location. Avoid creating another copy for the investigation.

An empty search cannot rule out bulk CSV files, unlogged downloads, old addresses or records created after the check. Keep these cases open until the operator accounts for them. No retention period or automatic cleanup is set by this test.

### When the workspace and the form disagree

Suppose a signup for the LA show has lost its contact link. The submission says it belongs to the festival, but the form belongs to the venue. If the email matches a request from the venue, leave the case open. Check the form and submission together before deciding who owns that history. Apply the same check to a click and its campaign. If both records belong to a separate workspace, leave them alone even when the email matches.

### An old form response and a new signup share an address

A fan signs up for the tour list, gets removed through Contacts and signs up again. The form report can show two responses and one current contact. Ordinary removal leaves the earlier response without a contact link. A retry of the first submission must leave it that way.

The [capture test](../src/lib/__tests__/local-capture.test.ts) exercises both signups and ordinary removal. The owner’s contact history and individual export must show only the second response. For a privacy request, review the older response separately. An address match alone cannot establish ownership or authorize reconnecting the records.

### Campaign history rehearsal

Run the full schema workflow in disposable CI. The retention fixture starts with a linked event, then tests a detached address, a different contact with that address, an inconsistent address and a foreign campaign. Each case must return `review` without a deletion audit. After restoring the correct link, force audit failure and then exercise the successful path. A separate workspace with the same email must stay unchanged. The runner rolls back the transaction.

This exercise covers records present at review time. A webhook arriving after commit can still create new history. Production API rollback, provider retention, backup restoration and late event handling remain release gates.

### A withdrawal arrives after someone signs up again

On Monday a fan unsubscribes. On Tuesday they sign up again with the same email and a new contact ID. On Wednesday Monday’s notification finally arrives. Check the time of the action separately from the time the notification arrived.

The [signed route test](../src/lib/__tests__/local-late-webhook.test.ts) starts with a committed erasure in a disposable database. It delivers Monday’s notification with a fresh signature. The old ID no longer matches. When only the campaign and address match, the atomic SendGrid handler skips events older than the new contact on every retry. It saves no new receipt for those events. A current unsubscribe still revokes permission and creates one receipt even if delivered twice. The legacy path keeps its previous suppression behavior and omits the pre-signup history.

The [direct database rehearsal](../scripts/sql/test-late-provider-history.sql) calls the database function with the replacement ID. The updated function must return `stale` twice, keep zero new identifying rows and apply a current withdrawal exactly once. Verify the installed database version separately. The migration leaves every existing receipt intact.

### Someone opens an old email after signing up again

A fan gets the tour tee email on Monday. On Tuesday we erase the test contact. On Wednesday the fan signs up again with the same address. On Friday they open Monday’s email and click the shirt. The link should still take them to the shirt. Friday’s click belongs to neither the new contact nor its activity report.

The [old message test](../src/lib/__tests__/local-old-message.test.ts) renders the original message in disposable CI and checks that its links work before erasure. It replays the open, product link and download after the new signup. The three original events must stay redacted. An old confirmation cannot confirm the new signup. The old footer and one-click links cannot change its permissions. Fresh links must still work. Turning off tracking leaves email permission in place, and repeated unsubscribes preserve the first withdrawal time. No mail leaves the runner.

For SendGrid, check which identifiers came with the notification. The signed test rejects a new action that names the erased contact, including retries. A current withdrawal with only the campaign and email still applies to a matching signup. Those two fields alone cannot tell us which message the fan used.

Keep permanent erasure paused. Review ambiguous receipts, changes to consent on the same contact and any copies already held by a provider. Record each remaining copy’s custodian, purpose, applicable retention decision, review date and verified outcome in the restricted case log. Include exports, event history, provider copies and backups.

## Before production

1. **Restore drill.** Establish an independently recoverable copy of each key with restricted access. In a separate environment restore the database and key material together. Verify known synthetic old and new markers, outstanding confirmations and rejected imports after recovery. A fresh database connection alone does not test disaster recovery.
2. **Key access.** Review Vault and function permissions. Keep raw secrets and fingerprint lookup out of browser roles, API responses and logs. Measure lookup cost on bulk imports with multiple generations. On key failure, pause affected writes, alert operators without addresses, restore the expected generation and verify both negative and positive fixtures before resuming.
3. **Existing data.** Audit case and whitespace collisions per workspace before adding the normalized index. Resolve ambiguous matches without merging consent. Test migration, rollback and concurrent writes against an isolated production-shaped copy. Keep suppression enforcement in place if the UI is rolled back.
4. **Erasure scope.** Require authorized owner action, record a minimal audit, and keep active jobs, uncertain outcomes, non-unsubscribe suppression and ambiguous ownership in review. Check detached events, free text, prior exports, external provider records, backups and any late webhook that might reintroduce identifiers. Document what remains and for how long.
5. **Rejoining.** The SQL challenge simulates a confirmation. Build a rate-limited request flow with a neutral response, safe token handling and explicit confirmation by POST. Do not lift suppression on link previews, imports or an ordinary form submission. Validate email-only permission and replay handling in a browser with simulated delivery.
6. **Operations.** Test user-visible outcomes for mixed CSV imports and unavailable keys. Confirm that a protected row cannot undo unrelated imports without a clear result. Rehearse key compromise and define how outstanding challenges are invalidated.

Release only after reviewing the above evidence. No production migration, key provisioning or external deletion is part of these tests.
