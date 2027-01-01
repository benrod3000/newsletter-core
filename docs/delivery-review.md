# Daily delivery review

The recovery cron runs daily in the 01:00 UTC hour. Its authenticated response includes pendingReview, a snapshot taken before recovery. It counts pending recipient rows with a dispatch start more than 15 minutes old, across all jobs. A dispatch can wait until the next daily run to be noticed.

The existing error logger reports two conditions under recover.deliveryReview.

- **Stale dispatches require provider review** includes the count. An email may have gone out even if its receipt never made it back. Check the affected workspace privately under Broadcasts → Check delivery and compare the time and recipient with provider records. If a historical job is missing from the current view, escalate to the backend owner for a restricted review. Leave uncertain deliveries on hold. Never replay a send to test it.
- **Delivery review count unavailable** means the count is unknown. Check database availability and query timeouts. The scan requests a three-second timeout. Recovery continues independently. A zero only means no matching rows at scan time.

The backend owner should check the production recovery invocation daily and investigate missing runs. A stopped cron cannot report its own absence. Check Sentry routing and confirm a human receives a synthetic incident before relying on notifications. Never invoke the live recovery route as a probe because it can send queued mail. Keep addresses, keys and message content out of tickets.
