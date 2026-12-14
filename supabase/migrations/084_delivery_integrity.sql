-- Draft migration; apply only after isolated database verification.
ALTER TABLE public.campaigns ADD COLUMN IF NOT EXISTS delivery_attempt_id uuid;
ALTER TABLE public.campaign_jobs ADD COLUMN IF NOT EXISTS delivery_attempt_id uuid,
  ADD COLUMN IF NOT EXISTS delivery_snapshot jsonb;
CREATE UNIQUE INDEX IF NOT EXISTS campaign_jobs_delivery_attempt_unique
  ON public.campaign_jobs(delivery_attempt_id) WHERE delivery_attempt_id IS NOT NULL;
ALTER TABLE public.campaign_job_recipients ADD COLUMN IF NOT EXISTS dispatch_started_at timestamptz;
-- A dispatch marker is deliberately never cleared automatically. An uncertain
-- provider outcome requires reconciliation, not another external side effect.

CREATE OR REPLACE FUNCTION public.guard_delivery_snapshot()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF OLD.delivery_snapshot IS NOT NULL AND NEW.delivery_snapshot IS DISTINCT FROM OLD.delivery_snapshot THEN
    RAISE EXCEPTION 'Delivery snapshot is immutable';
  END IF;
  IF OLD.delivery_attempt_id IS NOT NULL AND NEW.delivery_attempt_id IS DISTINCT FROM OLD.delivery_attempt_id THEN
    RAISE EXCEPTION 'Delivery attempt is immutable';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS guard_delivery_snapshot ON public.campaign_jobs;
CREATE TRIGGER guard_delivery_snapshot BEFORE UPDATE ON public.campaign_jobs
FOR EACH ROW EXECUTE FUNCTION public.guard_delivery_snapshot();
REVOKE ALL ON FUNCTION public.guard_delivery_snapshot() FROM PUBLIC;

-- Never reclaim or retire a recipient whose external dispatch is uncertain.
CREATE OR REPLACE FUNCTION public.claim_campaign_recipients(
  p_job_id        uuid,
  p_limit         integer DEFAULT 100,
  p_max_attempts  integer DEFAULT 3,
  p_stale_seconds integer DEFAULT 300,
  p_channel       text DEFAULT 'email'
)
RETURNS TABLE(
  subscriber_id uuid,
  email text,
  unsubscribe_token text,
  first_name text,
  last_name text,
  date_of_birth text,
  phone_number text,
  country text,
  region text,
  city text,
  timezone text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
BEGIN
  -- Retire anyone who opted out of THIS channel since the audience was snapshot.
  UPDATE campaign_job_recipients r
  SET status     = 'failed',
      error      = 'Opted out after this campaign was queued',
      updated_at = now()
  FROM subscribers s
  WHERE r.job_id = p_job_id
    AND r.status = 'pending'
    AND r.dispatch_started_at IS NULL
    AND s.id = r.subscriber_id AND s.workspace_id = r.workspace_id
    AND (
      s.suppressed = true
      OR CASE p_channel
           WHEN 'email' THEN s.consent_email_marketing = false
           WHEN 'sms'   THEN s.sms_consent = false
           -- An unknown channel retires nobody. Failing closed here would mark a
           -- whole audience terminally failed over a typo, and `failed` is not a
           -- state the recovery cron walks back.
           ELSE false
         END
    );

  RETURN QUERY
  WITH candidate AS (
    SELECT r.subscriber_id AS sid
    FROM campaign_job_recipients r
    WHERE r.job_id = p_job_id
      AND r.status = 'pending'
    AND r.dispatch_started_at IS NULL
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
         -- Added for the quiet-hours gate in M4: TCPA restricts marketing
         -- messages to 8am through 9pm in the RECIPIENT's local time, so the
         -- drain needs their timezone at the moment it decides to send.
         s.timezone
  FROM claimed cl
  JOIN subscribers s ON s.id = cl.sid
  JOIN campaign_job_recipients r ON r.job_id = p_job_id AND r.subscriber_id = cl.sid AND r.workspace_id = s.workspace_id
  WHERE s.suppressed = false
    AND CASE p_channel
          WHEN 'email' THEN s.consent_email_marketing = true
          WHEN 'sms'   THEN s.sms_consent = true
          -- Unknown channel reaches nobody, matching campaign_audience().
          ELSE false
        END;
END;
$function$;

REVOKE ALL ON FUNCTION public.claim_campaign_recipients(uuid, integer, integer, integer, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.claim_campaign_recipients(uuid, integer, integer, integer, text) TO service_role;

-- Reconcile SECURITY DEFINER grants in a fresh schema. Production already has
-- these privileges revoked; migration-only local databases must be equally safe.
-- Explicitly revoke all client roles, not just PUBLIC, because older database
-- histories can retain a direct grant when a function is replaced.
REVOKE ALL ON FUNCTION public.campaign_audience(uuid, text, uuid, text, text[], text[], double precision, double precision, double precision, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.campaign_audience(uuid, text, uuid, text, text[], text[], double precision, double precision, double precision, text) TO service_role;
REVOKE ALL ON FUNCTION public.enqueue_campaign_recipients(uuid, uuid, text, uuid, text, text[], text[], double precision, double precision, double precision, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.enqueue_campaign_recipients(uuid, uuid, text, uuid, text, text[], text[], double precision, double precision, double precision, text) TO service_role;
REVOKE ALL ON FUNCTION public.defer_campaign_recipients(uuid, uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.defer_campaign_recipients(uuid, uuid[]) TO service_role;
REVOKE ALL ON FUNCTION public.claim_campaign_recipients(uuid, integer, integer, integer, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_campaign_recipients(uuid, integer, integer, integer, text) TO service_role;
