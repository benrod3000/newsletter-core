# Daily delivery review

The recovery cron runs daily in the 01:00 UTC hour. Its authenticated response includes pendingReview, a snapshot taken before recovery. It counts pending recipient rows with a dispatch start more than 15 minutes old, across all jobs. A dispatch can wait until the next daily run to be noticed.

The existing error logger reports two conditions under recover.deliveryReview.

- **Stale dispatches require provider review** includes the count. An email may have gone out even if its receipt never made it back. Check the affected workspace privately under Broadcasts → Check delivery and compare the time and recipient with provider records. If a historical job is missing from the current view, escalate to the backend owner for a restricted review. Leave uncertain deliveries on hold. Never replay a send to test it.
- **Delivery review count unavailable** means the count is unknown. Check database availability and query timeouts. The scan requests a three-second timeout. Recovery continues independently. A zero only means no matching rows at scan time.

The backend owner should check the production recovery invocation daily and investigate missing runs. A stopped cron cannot report its own absence. Check Sentry routing and confirm a human receives a synthetic incident before relying on notifications. Never invoke the live recovery route as a probe because it can send queued mail. Keep addresses, keys and message content out of tickets.

## Check the scan and the notification separately

1. Look for the scheduled recovery request in production logs during the 01:00 UTC hour. Record the time and outcome in the private operations log. If the logs have expired, compare the database statistics below with the last check. A call means the scan query ran. It cannot tell you the count returned, whether recovery finished or who received a notification.
2. Run `npm test -- src/lib/__tests__/delivery-review-sentry.test.ts` locally. The test uses the server logger and Sentry SDK with an in-memory destination. Eight fictional stuck deliveries should produce one error with a count of eight. A failed lookup should produce a separate error without a count. Zero should stay quiet.
3. For a routing check, use one authorized synthetic incident tagged `op:recover.deliveryReview`. Verify the intended project, environment, rule and human receipt. A preview incident can only confirm rules that include preview. Keep the time and result in the private log. Never insert a stalled recipient into a live campaign.

For a read-only cross-check on the current Supabase setup, compare the call total for the all-jobs scan before and after the recovery window. The per-campaign review also filters by job and is excluded. The statistics start time marks the beginning of the observation period. Use the change in calls to check later runs. A changed start time, multiple matches or a missing row means the comparison is inconclusive. Do not reset statistics.

```sql
SELECT s.stats_since, s.calls
FROM extensions.pg_stat_statements AS s
JOIN pg_roles AS role ON role.oid = s.userid
WHERE s.dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
  AND role.rolname = 'service_role'
  AND s.toplevel
  AND s.query ILIKE '%pgrst%'
  AND s.query ILIKE '%count(%'
  AND s.query ILIKE '%campaign_job_recipients%'
  AND s.query ILIKE '%status%'
  AND s.query ILIKE '%dispatch_started_at%<%'
  AND s.query NOT ILIKE '%job_id%'
  AND s.query NOT ILIKE '%workspace_id%'
  AND s.query NOT ILIKE '%campaign_id%';
```
