-- Pre-release production function definition, captured read-only. Restore only after rolling back API.
-- This is a schema rollback aid, NOT a database backup.
CREATE OR REPLACE FUNCTION public.claim_campaign_recipients(p_job_id uuid, p_limit integer DEFAULT 100, p_max_attempts integer DEFAULT 3, p_stale_seconds integer DEFAULT 300, p_channel text DEFAULT 'email'::text)
 RETURNS TABLE(subscriber_id uuid, email text, unsubscribe_token text, first_name text, last_name text, date_of_birth text, phone_number text, country text, region text, city text, timezone text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  UPDATE campaign_job_recipients r
  SET status     = 'failed',
      error      = 'Opted out after this campaign was queued',
      updated_at = now()
  FROM subscribers s
  WHERE r.job_id = p_job_id
    AND r.status = 'pending'
    AND s.id = r.subscriber_id
    AND (
      s.suppressed = true
      OR CASE p_channel
           WHEN 'email' THEN s.consent_email_marketing = false
           WHEN 'sms'   THEN s.sms_consent = false
           ELSE false
         END
    );

  RETURN QUERY
  WITH candidate AS (
    SELECT r.subscriber_id AS sid
    FROM campaign_job_recipients r
    WHERE r.job_id = p_job_id
      AND r.status = 'pending'
      AND r.attempts < p_max_attempts
      AND (r.claimed_at IS NULL
           OR r.claimed_at < now() - make_interval(secs => p_stale_seconds))
    ORDER BY r.subscriber_id
    FOR UPDATE SKIP LOCKED
    LIMIT p_limit
  ), claimed AS (
    UPDATE campaign_job_recipients r
    SET claimed_at = now(),
        attempts   = r.attempts + 1,
        updated_at = now()
    FROM candidate c
    WHERE r.job_id = p_job_id AND r.subscriber_id = c.sid
    RETURNING r.subscriber_id AS sid
  )
  SELECT s.id,
         s.email,
         s.unsubscribe_token::TEXT,
         s.first_name,
         s.last_name,
         s.date_of_birth::TEXT,
         s.phone_number,
         s.country,
         s.region,
         s.city,
         s.timezone
  FROM claimed cl
  JOIN subscribers s ON s.id = cl.sid
  WHERE s.suppressed = false
    AND CASE p_channel
          WHEN 'email' THEN s.consent_email_marketing = true
          WHEN 'sms'   THEN s.sms_consent = true
          ELSE false
        END;
END;
$function$

REVOKE ALL ON FUNCTION public.claim_campaign_recipients(uuid,integer,integer,integer,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_campaign_recipients(uuid,integer,integer,integer,text) TO service_role;
