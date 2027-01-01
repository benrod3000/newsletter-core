-- Disposable CI only, after the original subscriber's erasure commits.
BEGIN;
SET LOCAL ROLE service_role;
DO $$
DECLARE
  w uuid := 'f0000000-0000-4000-8000-000000000002';
  original uuid := 'f0000000-0000-4000-8000-000000000003';
  campaign uuid := 'f0000000-0000-4000-8000-000000000004';
  replacement uuid := gen_random_uuid();
  late uuid := gen_random_uuid();
  current_event uuid := gen_random_uuid();
  address text := 'ci-webhook@example.invalid';
  earlier timestamptz := now() - interval '1 day';
  retained integer;
BEGIN
  IF EXISTS (SELECT FROM public.subscribers WHERE id=original)
    OR NOT EXISTS (SELECT FROM public.campaign_events WHERE workspace_id=w AND campaign_id=campaign
      AND subscriber_id IS NULL AND email='deleted@redacted.local' AND url IS NULL)
    THEN RAISE EXCEPTION 'expected committed erasure'; END IF;

  IF public.process_provider_suppression(late,w,campaign,original,address,'unsubscribe',earlier)
      IS DISTINCT FROM 'unattributable'
    THEN RAISE EXCEPTION 'late withdrawal attributed to removed contact'; END IF;
  INSERT INTO public.subscribers(id,workspace_id,email,created_at,consented_at,consent_email_marketing,confirmed,suppressed)
    VALUES(replacement,w,address,now()-interval '2 hours',now()-interval '1 hour',true,true,false);
  IF public.process_provider_suppression(late,w,campaign,original,address,'unsubscribe',earlier)
      IS DISTINCT FROM 'unattributable'
    THEN RAISE EXCEPTION 'old subscriber ID crossed into new signup'; END IF;
  IF EXISTS (SELECT FROM public.campaign_events WHERE id=late OR (workspace_id=w AND email=address))
    THEN RAISE EXCEPTION 'old ID restored identifying history'; END IF;

  -- Model the ID a campaign/address lookup could resolve without an explicit subscriber ID.
  -- Measure retention separately from consent. A stale response alone proves neither.
  FOR attempt IN 1..2 LOOP
    IF public.process_provider_suppression(late,w,campaign,replacement,address,'unsubscribe',earlier)
        IS DISTINCT FROM 'stale'
      THEN RAISE EXCEPTION 'unexpected delayed event outcome'; END IF;
  END LOOP;
  IF NOT EXISTS (SELECT FROM public.subscribers WHERE id=replacement AND workspace_id=w
    AND suppressed IS FALSE AND consent_email_marketing IS TRUE)
    THEN RAISE EXCEPTION 'older event changed current permission'; END IF;
  SELECT count(*) INTO retained FROM public.campaign_events
    WHERE id=late OR (workspace_id=w AND (email=address OR subscriber_id=replacement));
  IF retained<>0 THEN RAISE EXCEPTION 'late replay restored identifying history'; END IF;
  RAISE NOTICE 'Late provider rehearsal: identifying event rows after stale replay = %', retained;

  IF public.process_provider_suppression(current_event,w,campaign,replacement,address,'unsubscribe',now())
      IS DISTINCT FROM 'applied'
    THEN RAISE EXCEPTION 'current withdrawal ignored'; END IF;
  IF public.process_provider_suppression(current_event,w,campaign,replacement,address,'unsubscribe',now())
      IS DISTINCT FROM 'duplicate'
    THEN RAISE EXCEPTION 'current withdrawal replay missed'; END IF;
  IF NOT EXISTS (SELECT FROM public.subscribers WHERE id=replacement AND suppressed IS TRUE
      AND consent_email_marketing IS FALSE)
    OR NOT EXISTS (SELECT FROM public.campaign_events WHERE workspace_id=w AND campaign_id=campaign
      AND subscriber_id IS NULL AND email='deleted@redacted.local' AND url IS NULL AND metadata='{"gdpr_erased":true}')
    THEN RAISE EXCEPTION 'withdrawal or historical redaction lost'; END IF;
END $$;
ROLLBACK;
