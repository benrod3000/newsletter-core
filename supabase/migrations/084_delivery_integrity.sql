-- Draft migration; apply only after isolated database verification.
ALTER TABLE public.campaigns ADD COLUMN IF NOT EXISTS delivery_attempt_id uuid;
ALTER TABLE public.campaign_jobs ADD COLUMN IF NOT EXISTS delivery_attempt_id uuid,
  ADD COLUMN IF NOT EXISTS delivery_snapshot jsonb;
CREATE UNIQUE INDEX IF NOT EXISTS campaign_jobs_delivery_attempt_unique
  ON public.campaign_jobs(delivery_attempt_id) WHERE delivery_attempt_id IS NOT NULL;
ALTER TABLE public.campaign_job_recipients ADD COLUMN IF NOT EXISTS dispatch_started_at timestamptz;
-- A dispatch marker is deliberately never cleared automatically. An uncertain
-- provider outcome requires reconciliation, not another external side effect.
