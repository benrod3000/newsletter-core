-- Aggregate inventory only. Run with complete visibility or fail on RLS filtering.
BEGIN READ ONLY;
SET LOCAL row_security = off;
SET LOCAL statement_timeout = '30s';
WITH grouped AS (
  SELECT workspace_id, lower(btrim(email)) AS address_key,
         count(*) AS records,
         count(*) FILTER (WHERE email <> lower(btrim(email))) AS noncanonical,
         bool_or(suppressed) AS has_suppression,
         bool_or(suppressed IS FALSE AND consent_email_marketing IS TRUE
                 AND confirmed IS TRUE) AS has_eligible
  FROM public.subscribers
  WHERE workspace_id IS NOT NULL AND nullif(btrim(email), '') IS NOT NULL
  GROUP BY workspace_id, lower(btrim(email))
)
SELECT coalesce(sum(noncanonical),0) AS noncanonical_rows,
       count(*) FILTER (WHERE records > 1) AS duplicate_groups,
       count(*) FILTER (WHERE records > 1 AND has_suppression) AS suppressed_duplicate_groups,
       count(*) FILTER (WHERE has_suppression AND has_eligible) AS conflicting_permission_groups
FROM grouped;
ROLLBACK;
