# Veloce pre-launch verification and recovery runbook

Updated 2026-12-14. This is a release checklist, not a certification or a backup.

## Verified baseline

- Frontend production: newsletter.brod3000.com, commit 5191abfd282b8097c07948f8caee06276f0970fd (before the performance PR).
- Backend production baseline: newsletter-core.vercel.app, commit 6dc9629cf8a06d67d2b8a3007878869566b12824.
- Authentication fixes PRs #19 and #20 passed application, full-schema and delivery database CI and were merged. Verify current production alias and exact commit c3db0282e81c4ac96c04b2803b85fcd9b1101319 before declaring them live.
- Previous production preflight: 3 workspaces, zero security-invariant violations, no scheduled/sending campaigns, no pending campaign jobs, no active automation triggers. Re-run before any release or restoration.
- SendGrid atomic event flag configured; provider webhook signing key not configured. Automatic contact deletion remains off.

## Recovery procedure

1. Keep sending suspended during recovery. Check campaign jobs, scheduled campaigns and automation triggers; stop and investigate if any work is queued. Do not simply retry ambiguous provider deliveries.
2. Record live frontend/backend deployment IDs, commit SHAs, exact migration versions and configuration key names (never values in Git). Save a rollback target known to be compatible with the current schema.
3. Before real customers onboard, establish a database backup schedule with encrypted offsite retention and a restore rehearsal. Suggested initial policy: daily backup, 30-day retention; recovery-point target 24 hours and recovery-time target 4 hours, to be tested and agreed rather than promised. Supabase backup availability depends on plan. Last observed project backup was absent; no successful production backup or restore drill has been verified.
4. Export database schema and data via the supported Supabase backup/CLI workflow, with role/grant handling as documented. Keep credentials and backup files in a restricted encrypted store, not this repository. Back up storage objects separately: database backups do not restore file bytes. Record bucket configuration, provider configuration, deployment configuration, and cron settings separately.
5. Restore to an isolated disposable project with all external sends and webhooks disabled. Verify migration history, row counts, file checksums, workspace isolation, security invariants, suppression/consent state and representative application workflows. Avoid upgrading plans or creating paid projects without approval.
6. For an application regression use Vercel rollback to a compatible prior READY deployment; verify domain aliases, health checks and logs. An app rollback does not roll back database migrations. Never blindly replay historical migrations: production version names differ from some repo filenames. Use a reviewed forward repair for schema incidents.
7. If actual recovery is required, pause writes/sends, identify the restore point and potential data loss, reconcile provider-accepted deliveries and opt-outs received since backup, and verify all gates before resuming. Never restore a suppression ledger in a way that re-enables revoked consent.

## Browser acceptance checklist (not yet completed)

Use an authorized demo account and synthetic contacts only. No real message sends or account/credential changes. Test at desktop and 375–430 px mobile widths.

- Sign in/out, refresh, direct-link navigation, expired session and invalid token.
- Overview, contacts, lists, broadcasts, analytics, deliverability, settings, capture forms and media: load without console/network errors, inspect layout and keyboard accessibility.
- Workspace switch, viewer vs editor vs owner, draft navigation, no cross-workspace data.
- Draft campaign and preview only; verify estimates, disabled sends, no provider traffic. Use mocked/disposable sandbox for actual send workflow.
- Test form wizard and media deletion confirmation without deleting existing files; synthetic writes only if explicitly scoped.
- OAuth, enrollment, recovery codes and password reset in a disposable environment using controlled provider accounts.
- Capture screenshot and pass/fail evidence for each step.

## Performance observations

Production build baseline: entry 555.90 kB minified / 179.97 kB gzip; email editor 440.25 kB / 136.78 kB gzip; geo filtering 172.74 kB / 51.09 kB gzip. Compare both size and actual transferred bytes after the frontend optimization. No measured Core Web Vitals baseline is available without visitor or synthetic browser measurements.

Supabase advisor findings: five duplicate index groups, five missing FK indexes, 36 unused indexes. Verify definitions/dependencies before dropping duplicates; retain unused indexes until representative workload exists. RLS without policy on admin_users, organizations and subscribe_attempts may be intentional server-only access; do not add public policies to clear a warning. uuid_generate_v4 search path warning and native Supabase Auth leaked-password warning need applicability review (app uses custom workspace authentication).

## Release gate

Do not mark ready for real customers until authenticated acceptance, tested backup/restore, verified provider webhook authentication, production runtime checks, and a representative performance measurement are complete. No real mail until explicit approval and controlled testing.
