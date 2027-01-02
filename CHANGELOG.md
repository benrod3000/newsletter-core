# Veloce backend changelog

The public product changelog lives in the frontend at `src/data/changelog.js` and is published at [Veloce Changelog](https://newsletter.brod3000.com/docs/changelog). This file records backend release changes and operational caveats. Entries describe verified work rather than future plans.

## January 1, 2027

- Record the provider outcome and first permitted image load and download click against the individual form response. One-time permission stays with that delivery. Older responses have no inferred history. Apply `form_email_activity` before deploying the API. The tracking-only opt-out now withdraws measurement on existing download emails as well.

- Use `phone_number` in workspace and admin contact downloads. Requesting the retired `phone` field broke exports on databases rebuilt through migration 072. The JSON now omits that old key. No database change. Added [checks for old emails and form responses](docs/contact-erasure-readiness.md) after a new signup.

- Guard direct SendGrid database calls against events older than a replacement contact. The `skip_pre_signup_provider_receipts` migration checks the locked contact before writing history. Retries of pre-signup events return `stale` each time. Existing receipts and consent rules for current contacts stay in place. Requires separate database rollout.

- Keep SendGrid events that predate a contact out of that contact's campaign history. The atomic handler skips those events before recording a receipt. Legacy suppression is unchanged. [Test scope and limitations](docs/contact-erasure-readiness.md) cover the direct database path. No production webhook configuration or erasure change.

- Count stale pending dispatches across all jobs before daily recovery. Report a positive count or a failed check through the existing error logger. See [delivery review](docs/delivery-review.md). No change to retry policy, schedule or schema.

## December 31, 2026

- Keep rejected field values and database messages out of workspace and admin CSV diagnostics. Admin batch failures report confirmed inserts instead of an inferred file row. Import permissions and conflict handling stay unchanged.

- Stage a single database transaction for password signup. WordPress login stays disabled until both signup paths coordinate on the same email address.

- Stage WordPress.com sign-in behind a switch that defaults to off. The database script requires a separate rollout. Completed sessions use the existing login history.

## December 29, 2026

- Add an isolated WordPress.com signup and returning login rehearsal. CI supplies the identity store on disposable Supabase and simulates the provider. No production migration, public login route or change to existing providers.

- Stage the WordPress.com Connect identity checks for profile-only tokens, verified email and explicit account linking. This module has no public endpoint, database writes or session creation. Activation still requires provider configuration, a verified profile response and browser-bound single-use state storage.

- Respect the form owner’s device location setting before resolving coordinates or matching retry payloads. IP-only forms ignore device coordinates from old clients. Existing forms keep their behavior without a migration.

- Count distinct local dates for each weekday and hour in Email activity. Repeated events and both occurrences of a fall-back hour on one date count toward one active date. Return aggregate counts only, using the existing event query.

- Report counts of recent contacts with capture form, import or unknown creation markers in the existing workspace analytics query. Exclude the legacy consent backfill from known imports. Missing markers, including imports without a permission assertion, remain unknown. No raw source values, additional queries or consent changes.

## December 28, 2026

- Compare featured city additions against the preceding equal window using the same workspace and normalized location fields. Include prior city coverage. Skip comparisons for empty history, more than 10,000 prior additions, query failures or incomplete pages. No schema change.

- Summarize up to three recorded cities among recent contact additions from the existing paged workspace query. Keep region and country distinctions. Omit singletons and withhold the summary if row totals disagree. No extra API request or geocoding.

- Add a count-only email summary for a verified workspace list. Use the same confirmed audience count as broadcast review. Return no member details and withhold inconsistent totals. No changes to delivery or list membership.

- Return aggregate email exclusion reasons with applied radius counts. Use the existing campaign audience IDs across every matching page and count each excluded contact once, prioritizing suppression, missing permission and then confirmation. The summary does not change sending or list membership.

- Treat Resend SDK application errors with no HTTP status, a timeout or an unreadable server error as uncertain for keyed sends. Reuse the existing recipient key and consent checks. Unresolved attempts stay pending for review. Unkeyed sends retain their existing policy.

## December 27, 2026

- Add a ten-minute, actor-bound receipt for saving reviewed click matches. The server checks membership again and uses a service-only transaction to recheck the actor, campaign, addresses and permissions, then create one static list. Requires the save_click_list migration before rollout. Remove click-list memberships when tracking or marketing permission, confirmation, suppression or address no longer matches. Preserve ordinary list memberships. Recheck the original click list before each email attempt, including recovery. Reject manual additions and SMS sends to click lists.

- Add an on-demand, read-only click audience review for owners and editors of sent email broadcasts. Return aggregate counts only. Require matching contact ID and address, confirmation, both current permissions and no suppression. Reviews above 50,000 events or 5,000 linked IDs fail without partial counts. No list or delivery job is created.

- Pause permanent erasure in the legacy admin screen and endpoint until the verified request and atomic deletion procedure is ready. A blocked request changes no records. Ordinary workspace removal is unchanged.
- Withhold legacy individual contact downloads when the audit write cannot be confirmed. Leave email addresses out of the suggested JSON filename.

## December 26, 2026

- List email previews and new delivery queues now require confirmed subscribers with email permission. Pending contacts stay on the list. SMS rules are unchanged.

- Applied map filters can now request the number of contacts eligible for email across all matching pages. An unavailable count leaves the contacts visible.

- I checked a live broadcast in Gmail. The footer worked, but the one-click unsubscribe headers were missing. Veloce now passes both headers to Resend. Download emails also use the one-click endpoint while keeping the confirmation page for anyone who clicks the footer. I checked again after the fix. Gmail received both headers, and the domain’s DKIM signature covered both. I unsubscribed through the footer and verified the test list had zero eligible recipients.

## December 25, 2026

- Campaign tests now stop before dispatch if sandbox mode is on or unknown. A simulated result cannot authorize a broadcast.

- Fixed first-time Google and GitHub signup. The organization, workspace and owner are created together. Concurrent OAuth callbacks for one verified address reuse the same workspace.

- Fixed the first redirect for Google and GitHub sign-in. Both now send the registered client ID under the name the provider expects.

- Keep contacts without email permission during ordinary single and bulk deletion so CSV reimports cannot reset their consent.

- Skip the provider check when sandbox status is missing. The test email endpoint already blocks this case.

- Report sandbox mode without probing providers. Keep unverified keys and senders unknown. Check viewer export denial on disposable Supabase.

- Provider tests now require an owner, a saved sender and an explicitly non-sandbox workspace. Use the primary campaign sender first, label Resend correctly and report provider acceptance only when the dispatcher confirms it.

- Preserve pending reconciliation after an uncertain email dispatch if a later permission check stops the retry or the retry is rejected. Close known failures on reserved recipients directly because the legacy completion RPC can leave them pending and ineligible for reclaim. No schema changes.

- Both CSV routes check legacy mixed-case and padded addresses within the workspace before writing. Skip matches without changing consent and stop the request if lookup fails. Exact uniqueness still handles concurrent normalized CSV writes. No historical deduplication or protection against concurrent non-normalized writes by other systems.

## December 24, 2026

- Workspace CSV imports reject file-wide marketing consent with HTTP 422 before writes if any header is outside the supported contact fields. Unchecked imports still insert new contacts without consent and skip existing addresses. This does not synchronize suppression lists.

- Skip Capture Form download emails unless the workspace explicitly has sandbox mode off. Retain the immediate file fallback.

- Require explicit device_location_consent for browser coordinates. Older forms fall back to configured IP estimates. The submission retry key remains unchanged.
- Show the three largest current city groups per acquisition link with at least five distinct new contacts each.
- Separate new contacts, existing matches and unclassified historical submissions by link. Record optional, allowlisted form link labels and report submission totals by link. Apply the link_source migration before deploying the submit endpoint.

- Email activity supports open and click counts by local hour and weekday with historical timezone offsets. Opens remain the default.

### Contact privacy

- Add a read-only email collision inventory and disposable mixed-case reimport test. CSV behavior remains unchanged.

- Omit raw email addresses from new automatic cleanup audit entries. Existing records are unchanged.
- Block legacy admin deletion for suppressed contacts or missing email consent. Exercise reimport and campaign eligibility in disposable database checks.
- Honor workspace restrictions on owner exports and deletion. Restrict deletion to owners and omit database error details from failure responses. Atomic erasure remains pending.

## December 18, 2026

### Capture Form delivery checks

- Recheck the saved address and suppression before download email delivery. Skip sending on failed or missing lookups. Record the conversion before attempting delivery and preserve the saved response on ambiguous provider errors.
- No migration. Conversion recording remains best effort. Interrupted requests have no durable delivery queue and keyed replays do not resend.

### Narrower contact privacy downloads

- Use explicit fields for workspace and legacy admin contact exports; exclude subscriber action tokens, unreviewed URL/event metadata and internal note author IDs. Preserve existing workspace scoping, raw subject network fields and allowlisted network geography. Label downloads as partial subject-record exports, not complete access responses. Legacy admin downloads require owner access, return generic errors on event-read failures, and are no-store. Legacy event reads use bounded keyset pagination and reject oversized responses rather than silently truncating. Related detached records, retention and reviewed-request workflows remain unresolved. No schema migration or deletion.

### Current tracking permission coverage

- Analytics includes the current count of email-eligible contacts with explicit tracking permission. Missing or inconsistent counts remain unavailable. Historical send denominators and recipient records are unchanged. No migration or backfill.

### Capture Form retention preview

- Add owner-only, workspace-scoped counts for submissions older than 30, 90, 180 or 365 days. Count missing timestamps separately. No raw values, automatic expiration or deletion. The preview covers submission columns only. Counts are independent reads, not a transaction.
- Release the API before the dashboard. No migration is needed.

## December 17, 2026

### Capture Form text permission

- Respect the SMS switch on public forms. Reject stale or implicit grants before contact writes. For new contacts, require the explicit checkbox version, a configured phone field and a normalized phone. Preserve existing choices on repeat submissions and conditionally fill missing unconsented numbers. No migration or historical repair. This does not verify phone ownership or enable sending.
- Roll out the API before the matching form renderer. Refresh cached forms if text choices are rejected.

### Capture Form submission reliability (#52)

- Stop before delivery and conversion when required membership or submission persistence fails. Same-attempt retries use a scoped submission UUID. Only the insert winner initiates delivery. No schema change. Deploy the API first.
- Contact and membership changes can precede a failed response write. Delivery and analytics remain best effort after persistence. A replay acknowledges storage only. Older clients without an attempt ID retain their existing retry semantics.

### Verified production release (backend #43, frontend #58)

- Accuracy-first Smart Tags: retire automatic persistent classifications and the nightly workspace scan. Existing manual and legacy tags are preserved without claiming provenance. Contact notes response adds current, consent-gated 45-day recorded open/click evidence, computed only when requested using exact counts; missing evidence remains unavailable, and zero events do not imply disinterest. Notes/tag read failures return errors. Legacy run endpoint refuses writes, cron endpoint is inert and no longer exempt from Basic Auth. No schema migration, data deletion, external enrichment or new scheduled job. 

- Audit AUD-01/03/04: Contacts and all CSV export query paths share the same strict status predicates, including suppressed/unsubscribed and health filters. Embedded membership predicates target the selected relation alias. Unknown/repeated statuses fail closed. Contact paging adds a unique tie-breaker and refuses missing or inconsistent exact counts. No migration.

- Audit SEND-01/02: scheduled broadcasts conditionally claim the selected workspace, revision and due time, dispatch only the claimed content and propagate the same durable attempt ID into the queue. Stale recovery no longer resets missing or mismatched delivery identity to draft; uncertain claims require operational reconciliation. Scheduled outcome persistence failures are reported rather than silently ignored. No database migration or scheduler cadence change. No live email test.

Verified production merge SHAs: backend `6f37376336b176e6b663795d1f9153b8c4320730`, frontend `e815f45096767a073088685380b5e8ca3d6e45a3`. Both production deployments reached READY with their normal aliases. CI passed 650 backend and 304 frontend tests, backend full schema/delivery checks, typecheck, lint, builds and changelog. Public notes confirmed rendered. Authenticated acceptance and live provider delivery remain unverified; no database migration or live mail. Existing daily scheduling cadence and legacy automation worker are separate outstanding launch issues. See frontend audit PR #57.

### Verified production release (backend #45, frontend #59)

- Audit SEND-04A–G: pause legacy custom automation creation and execution, external trigger webhook, and background confirmation reminder/expiry and auto-clean jobs. Retired handlers refuse execution; related cron entries and auth exemptions were removed, and capture submissions no longer enqueue unprocessed automation logs. Existing definitions, prior logs, contacts and suppression history remain unchanged. Reviewed broadcasts, initial signup confirmation and requested capture-form delivery remain separate. No migration, real sends or deletions.

Verified production merge SHAs: backend `150101c88b12c92d92d7bdbe64ebfe9651474fa2` and frontend `b8c259df7031f293d55490c7688dbf4a5464b467`. Exact PR CI passed 653 backend/306 frontend tests, typecheck, lint, build, schema and delivery DB checks. Both production aliases READY; public changelog rendered the new automation pause entry. Initial deployment-specific error/fatal counts returned no groups. Existing Supabase campaign processing cron remains active every five minutes, with six successful runs in the last 30 minutes (including one after backend READY). This corrects the preceding daily-only scheduler concern; timing and actual provider delivery remain unverified.

### Verified production release (backend #46, frontend #60)

- Audit SEND-05 and SEC-03: explicit token unsubscribe withdraws current marketing permission and sets suppression when previously suppressed or a stale timestamp is present, preserving the first recorded suppression timestamp. Success requires a matching update; unknown/malformed token and DB errors remain distinct. Owner-only bulk housekeeping preview and deletion are paused while retaining contacts and suppression history; the admin panel reflects current availability. Broadcast final review now explains earliest scheduled processing eligibility and possible delay; user confirmation and send receipt checks are unchanged.

Production merge SHAs `f933a3050e52835d6aee3dfe6bf6a8bfb3f798dd` (backend) and `85a7b2d4a5ed3a533aaa555ed0a117712bf6810f` (frontend) both READY with their usual aliases. All CI/changelog, 652 backend and 307 frontend tests, backend full-schema and delivery database checks passed. Public changelog rendered "Clearer scheduling and opt-out safeguards." Initial deployment-specific 15-minute error/fatal scans returned no groups; low traffic limits assurance. No live unsubscribe, send, deletion or migration. Provider-side suppression, legacy signup/confirmation, raw IP and detached-submission retention and atomic erasure remain launch gates, documented in frontend audit PR #57.

### Verified production release (backend #48, frontend #61)

- Retire the legacy signup page, outbound confirmation helper and third-party IP lookup. Older confirmation links require a deliberate action with current marketing consent and suppression checks. The result page no longer forwards download parameters. Public web copies of sent broadcasts use generic content without recipient lookups.
- Gate new broadcast trackers and Capture Form download attribution on analytics permission. Require signed attribution and recheck consent and campaign workspace before recording. Old unsigned HTTP(S) links continue to navigate without adding events. Clicks no longer update saved contact locations. Counts may decrease, including claimed offers. No new schema, migration, history deletion or real email test. Legacy redirects, replay, concurrent open deduplication and the interval between permission checks and writes remain limitations.

The owner approved backend #48 and frontend #61 subject to CI. Backend `d07f77e55eb5e5c487a03ca5b880dc3aaaeb54e5` and frontend `5afddd7986ff7c11707bb38fce16d47e8544488a` reached Vercel READY with production aliases. CI passed 666 backend tests in 87 suites and 307 frontend tests in 54 suites, builds, lint, type checks, both changelog checks and backend schema and delivery database checks. Browser verification showed the retired signup notice and both new public changelog entries. Initial deployment-specific error and fatal log queries returned no groups. This is a short observation window. No live email, contact mutation, migration or historical cleanup was performed during verification.

### Verified production release (backend #50, frontend #62)

- Capture Forms expose the subscription setting and accept a versioned optional email tracking choice only for new email subscriptions. Unchecked, absent and legacy choices cannot enable analytics. Existing contacts retain their email and analytics choices, including insert races. Requested download tracking requires both the current form choice and saved permission. A changed subscription setting rejects a stale versioned form. Public forms remain single opt-in and do not verify mailbox ownership. Token holders can turn tracking off separately or unsubscribe from both. The unsubscribe page now reports an unmatched token without claiming success. No new schema, historical IP changes or provider test.

Owner-approved #50 and #62 reached Vercel READY on the production domains at backend `ef4697f61e97745183e69d75c711d33cabcfbd7b` and frontend `9239591e8cc014bca95fb0110ef7c2b2066538df`. CI passed 678 backend and 311 frontend tests, type checks, lint, builds, changelog checks, full schema and delivery database validation. Browser checks confirmed both preference actions with a dummy token and the published privacy notice and changelog. Initial deployment-specific error and fatal queries returned no groups. No live signup, email, subscriber updates, schema changes or retention cleanup during verification. The backend build skipped Sentry source map upload because its token was unavailable.

### Pending verification and rollout



- Add optional exact-origin CORS support for one explicitly configured Veloce preview host (`VELOCE_PREVIEW_ORIGIN`). Only non-admin API paths accept this additional origin; existing origin behavior, authentication, rate limits and workspace permission checks are unchanged. No wildcard preview hosts or database changes. Disabled when unset or invalid. Requires CI, explicit production environment configuration and browser preflight verification before authenticated preview testing.

## December 16, 2026

### Pending verification and rollout

- Capture Intelligence adds a scoped editor-only per-form aggregate report for 7/30/90-day submission windows. Separates stored submission rows, current distinct linked contacts, canonical email eligibility, valid coordinate coverage and recorded location-source labels. Reports neither new acquisitions nor attributed conversions; no contact identifiers or raw IP data returned. Bounded reads (10,000 rows, 2,000 linked IDs), no partial counts and no migration. Requires CI and production verification.

- Production authentication requests encountered an unavailable Upstash endpoint. Prepared a server-only database token bucket with atomic per-key consumption, HMAC-pseudonymous keys, indexed bounded expiry cleanup, explicit service-role-only grants and fail-closed behavior for authentication even with missing configuration. Existing thresholds and tracking failure policy retained. Requires fresh full-schema CI, tracked migration, type regeneration, security and production verification. Do not remove the existing limiter configuration as a workaround.

- Geographic audience comparison provides per-area matched and confirmed email-eligible counts, distinct union counts and overlap for up to five areas. Reuses existing geographic and campaign audience RPCs, projects only IDs and location evidence, honors the selected location source, caps combined scanned rows at 50,000, returns no contact IDs, and refuses partial results. Read-only preview; concurrent changes can affect results. No migration or provider cost.

### Verified production releases

- Saved contact coordinate provenance and source filters deployed (backend #37, commit 437705f8; frontend #41). Production migration and security invariants checked; existing contacts left unattributed. Submission location history and restricted raw IP access, automatic edge enrichment and strict radius validation were previously deployed. Raw IP retention and orphaned-submission erasure remain outstanding.

## December 15, 2026

### Pending verification and rollout

- Prepared nullable source attribution for saved contact coordinate pairs. Capture Forms label new server-written IP estimates and visitor-reported pairs; existing points remain unknown. Coordinate changes invalidate stale labels, and location enrichment uses conditional writes to avoid overwriting concurrent edits. Requires migration, fresh schema CI, type regeneration and security verification. Adds strict source filtering for Contacts, saved-filter queries, CSV and radius summary counts; filtered email eligibility intersects canonical campaign audience IDs with the matched set. Background clusters and coordinate coverage stay workspace-wide. No new sending path.

- Invalid, incomplete, duplicate or excessive radius selections now fail closed with HTTP 400 in Contacts, CSV export and geographic summary instead of falling back to an unfiltered audience or silently dropping circles. Valid legacy single-area queries and omitted-radius defaults remain supported. No migration or campaign dispatch changes.

- Submission location provenance and independent IP-derived geography are prepared in an additive migration and application update. Existing submissions remain unknown rather than being retroactively classified; IP geography survives optional browser coordinates or a declared postal code. Disabled collection remains disabled. Requires full-schema CI, tracked production migration, generated types and security verification before deployment. Adds a workspace-scoped recent submission history endpoint (10 records, explicit truncation, no-store); editor access is required and raw IP is selected only for owners through this endpoint. Direct authenticated database access is limited to activity/count columns and direct submission insertion is revoked. Detailed history uses current membership, role and explicit workspace/contact checks before a server-side read. Owner-authorized contact privacy exports include linked submissions; historical orphaned records and erasure/retention still need separate review. Public UI and release notes: https://github.com/benrod3000/newsletter/pull/38.

- Capture forms with location collection enabled read validated Vercel edge IP and approximate geographic data without the previous plaintext external lookup. Partial location data remains usable without invented coordinates. New contact records can retain IP-derived time zone; raw IP stays on the submission, not copied to the contact. Existing disabled forms remain disabled. Detailed independent IP snapshots and provenance require a later schema migration. Coordinate with frontend default and disclosure changes.

- Workspace broadcast send and schedule requests require a short-lived signed receipt issued after a provider-accepted test for the same saved campaign revision, workspace, and account. Conditional revision/status writes reject concurrent changes, and scheduled broadcasts must be unscheduled before editing. No migration. Coordinate deployment with the matching frontend; older clients cannot submit without a receipt. Legacy admin routes and provider/branding changes are outside this guarantee.

- Analytics separates email broadcast cohorts from SMS, exposes recorded unique engagement totals and sent denominators for current/prior periods, and returns current coordinate coverage and the reporting end timestamp. Existing rate fields remain compatible; zero-denominator presentation is handled by the frontend. No schema changes.

## December 14, 2026

### Pending verification and rollout

- Broadcast audience estimates return radius center coordinates for final-review comparison, reject missing or invalid counts rather than returning zero, and explicitly disable caching. No send pipeline or schema changes.

- Per-form analytics now uses exact workspace-scoped event counts with optional 1–90 day reporting windows, bounded concurrency, and explicit unavailable conversion ratios for missing or zero load counts. Counts are recorded events, not unique visitors. No schema change.

- Geographic summary returns workspace-wide coordinate coverage and confirmed email eligibility inside selected areas. It uses the canonical campaign audience predicate, deduplicates overlapping circles, and reports unavailable counts rather than truncated totals. No migration required.

- Analytics includes a workspace-scoped exact confirmed email audience count, excluding suppressed and non-consenting contacts and missing email addresses. An unavailable count is null rather than zero. This measures eligibility, not delivery; no migration required.

- Capture form submissions honor the stored automatic location setting before any IP lookup or browser coordinates are accepted. Disabled forms no longer persist submission IP addresses; rate limiting still uses the request IP. Declared postal codes are kept separate from inferred submission locations, and coordinate pairs are validated. No schema migration required; existing stored locations are unchanged. Declared postal codes still need independent geocoding before they can be included in radius targeting.

### Released

- Integrated campaign lifecycle, recipient consent, delivery integrity, subscriber management, privacy and reporting safeguards ([#14](https://github.com/benrod3000/newsletter-core/pull/14)).
- Added full-schema regression coverage for atomic provider event processing, including duplicate, stale and campaign-independent suppression events ([#15](https://github.com/benrod3000/newsletter-core/pull/15)).
- Corrected pagination boundary and cursor validation; incomplete reads are rejected instead of silently truncated ([#16](https://github.com/benrod3000/newsletter-core/pull/16)).
- Added verified two-factor enrollment status and safeguards for changes to existing enrollment ([#17](https://github.com/benrod3000/newsletter-core/pull/17)).
- Replaced capped submission-row scans with workspace-scoped exact counts for capture forms ([#18](https://github.com/benrod3000/newsletter-core/pull/18)).
- Enforced single-use recovery codes with persistence checks and current account permission validation ([#19](https://github.com/benrod3000/newsletter-core/pull/19)).

### Verification and rollout notes

- Latest backend production commit verified at the time of writing: `7b452fd3a895dd421a3195fa4e1b78f8eb50fbc8` (READY).
- Delivery, full-schema and application CI passed for the authentication changes.
- Delivery integrity, atomic provider suppression and the auto-clean audit constraint migrations have been applied. Production migration identifiers should be reconciled with the deployed migration history rather than blindly replayed.
- SendGrid atomic event processing is configured; provider webhook authentication still needs configuration and controlled end-to-end validation.
- Automatic contact deletion remains disabled.
- Authenticated browser acceptance, real provider integration testing, and backup restoration rehearsal are outstanding. These changes do not constitute a production-readiness certification.
- OAuth identity verification ([#20](https://github.com/benrod3000/newsletter-core/pull/20)) passed CI and was merged, but is not yet verified on the production alias.

### Deployment confirmation (later December 14)

- Geographic coverage and confirmed email eligibility ([#28](https://github.com/benrod3000/newsletter-core/pull/28)) verified READY at production commit `16af7bc82b4d546947e4b2f8c108e26c26a7db3a`.

- Capture Forms location privacy ([#26](https://github.com/benrod3000/newsletter-core/pull/26)) and Overview email reachability ([#27](https://github.com/benrod3000/newsletter-core/pull/27)) are included in verified production commit `58fd325646a5767de27e36ffb84052e36cf709f5` (READY). Browser acceptance is outstanding.

- OAuth identity verification ([#20](https://github.com/benrod3000/newsletter-core/pull/20)) is confirmed on the production alias at commit `b866ef6926eaa373622de48f393be644fb49d362` (READY). Google identities require explicit email verification, and unsuccessful or ambiguous account lookups are rejected. Full provider sign-in and signup acceptance still require testing.
