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
