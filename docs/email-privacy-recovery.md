# Email privacy after a restore

## The guest list from yesterday

At 9 AM you save the guest list. At noon a fan unsubscribes. At 3 PM you restore the 9 AM copy. The fan is back on paper, but their noon decision still counts.

Keep imports, scheduled sends, automation and rejoin links paused during recovery. Assign a recovery owner and an independent reviewer. Use the restricted case log for evidence. Never paste addresses, message bodies, download links or credentials into an issue.

## Trace the delivery

Start with the verified workspace, contact and time range. Check each delivery attempt, including a fallback provider if one was tried. A timeout leaves delivery uncertain. Do not resend just to see who received it.

| Adapter | What the code can send | What to check |
| --- | --- | --- |
| [SendGrid](../src/lib/email/sendgrid.ts) | Recipient, content, headers, optional campaign and subscriber IDs in custom arguments | Compare the scoped delivery record with event history. Review IDs and address together. |
| [Resend](../src/lib/email/resend.ts) | Recipient, content, headers and an optional idempotency key | Check the attempt and any retries together. A retry key alone cannot establish ownership. |
| [Amazon SES](../src/lib/email/ses.ts) | Destination and a raw message including subject, content and headers | Check the account and destination used by the specific attempt. Review linked notifications separately. |

These are outbound fields. They do not establish what a provider stores or for how long. For each provider, record who controls the sending account, which records were checked, the request reference, any outstanding copies, the next check date and the evidence for the outcome. Preserve suppression while resolving deletion requests. A provider acknowledgment alone cannot close the case.

## Reconcile before resuming

1. Isolate the restored database. Verify the backup time and identify gaps through the proposed restart time. Keep the original evidence separate.
2. Invalidate pending rejoin links. An old snapshot can bring back a link already used. Verify key availability across every generation before matching opt-outs.
3. Compare the restored list against an independently verified, workspace-scoped inventory of later withdrawals, complaints, bounces and pending erasures. Keep uncertain cases blocked. A missing entry alone cannot authorize a send.
4. Review late provider events and queued work before allowing any dispatch. Check for a gap between reconciliation and restart. Leave sending paused if the source is incomplete, a job is unresolved or a restored copy still needs review.
5. Have the reviewer record the decision for each affected workspace. Track backup copies, access restrictions, approved expiry dates and responsible owners separately. Never promise a deletion date without evidence.

## What the rehearsal proves

The [disposable runner](../scripts/test-contact-erasure.py) restores synthetic opt-out data into a separate database. It consumes a link on the source after the snapshot, models two later opt-outs outside the source database, then clears pending challenges on the restored copy. A synthetic inventory supplies missing blocks twice to check that retries are safe. Older blocks stay in place. Only a fresh confirmation works, and only once.

This is a partial database exercise. Imagine the backup ends at entry 40 and a separate record shows that the last entry was 42. If you have only 41, stop. If you have only 42, stop. Verify that both entries belong to the right workspace before applying either. The test rejects missing, duplicate, reversed and out-of-scope entries before writing. It then applies the complete pair twice.

The rehearsal uses a fixed in-memory record of synthetic addresses. It reads no withdrawal list from the source after the snapshot. The fixture assumes a trusted cutoff and complete, verified entries. It does not establish durable storage, authenticity or access controls for a real inventory. It does not recover a lost production database, contact a provider, reconcile live jobs, or implement an operational pause. Independent inventory storage, actual retention periods and recovery authority remain open.

## Restoring a giveaway file

Imagine two artists each uploaded a file named `tour.txt`. The files have the same length. Seeing the right title and file size in both libraries would still miss a swap.

The [media rehearsal](../.github/workflows/media-recovery.yml) uses two fictional workspaces and separate local Supabase projects. The [test](../src/lib/__tests__/local-media-recovery.test.ts) copies five tables scoped to the fixtures and downloads the objects separately. It stops the source, runs migrations on a fresh target, restores the rows and confirms the target folders are still empty. It checks each object against the original workspace, path, byte count and SHA-256 digest before uploading it. It then opens the restored links and checks the actual contents, widget references, quota usage and access to each library. The links themselves are public by design.

Run **Media recovery** in Actions to repeat the exercise. It uses only disposable local services. No real accounts, sending credentials, hosted data, schedules or backup artifacts are needed. Never point the fixture at a hosted project.

For a real restore, keep sending paused. Record the snapshot time, elapsed time, schema and grant checks, missing or extra objects, checksums and reviewer decision in the restricted recovery log. Keep the manifest with the protected backup and verify its provenance separately. If the destination host changes, check the links in saved content as well as the library. Hold the restore for review on any mismatch.

The rehearsal uses the same local URL on fresh infrastructure. It does not establish production backup coverage, a trusted offsite copy, key recovery, new-domain link repair or recovery time for an entire account.
