-- Characterize deployed conflict and deletion predicates BEFORE the candidate
-- index exists. Report gaps without requiring them to persist in future builds.
SAVEPOINT reimport_baseline;
SET LOCAL ROLE service_role;
DO $$
DECLARE
  w uuid := 'f0000000-0000-4000-8000-000000000002';
  s uuid := 'f0000000-0000-4000-8000-000000000003';
  eligible integer;
BEGIN
  UPDATE public.subscribers SET email='CI-WebHook@Example.invalid',
    suppressed=true, suppressed_reason='unsubscribe', consent_email_marketing=false WHERE id=s;
  DELETE FROM public.subscribers WHERE id=s AND workspace_id=w AND suppressed=false;
  IF FOUND THEN RAISE EXCEPTION 'ordinary delete lost suppression'; END IF;
  INSERT INTO public.subscribers(workspace_id,email,confirmed,consent_email_marketing,suppressed,consented_at,created_at)
    VALUES(w,'ci-webhook@example.invalid',true,true,false,now(),now())
    ON CONFLICT(workspace_id,email) DO NOTHING;
  SELECT count(*) INTO eligible FROM public.campaign_audience(w,'confirmed',NULL,NULL,NULL,NULL,NULL,NULL,NULL,'email');
  RAISE NOTICE 'Baseline mixed-case eligible recipients: %',eligible;
  IF NOT EXISTS (SELECT FROM public.subscribers WHERE id=s AND suppressed AND consent_email_marketing=false)
  THEN RAISE EXCEPTION 'legacy suppression overwritten'; END IF;
END $$;
ROLLBACK TO reimport_baseline;

-- Use an independent synthetic contact without events or foreign keys.
SET LOCAL ROLE service_role;
DO $$
DECLARE
  w uuid := 'f0000000-0000-4000-8000-000000000002';
  sample uuid := gen_random_uuid();
  was_removed boolean;
  eligible integer;
BEGIN
  INSERT INTO public.subscribers(id,workspace_id,email,confirmed,consent_email_marketing,suppressed,created_at)
    VALUES(sample,w,'ci-no-consent@example.invalid',true,false,false,now());
  DELETE FROM public.subscribers WHERE id=sample AND workspace_id=w AND suppressed=false;
  was_removed := FOUND;
  INSERT INTO public.subscribers(workspace_id,email,confirmed,consent_email_marketing,suppressed,consented_at,created_at)
    VALUES(w,'ci-no-consent@example.invalid',true,true,false,now(),now())
    ON CONFLICT(workspace_id,email) DO NOTHING;
  SELECT count(*) INTO eligible FROM public.campaign_audience(w,'confirmed',NULL,NULL,NULL,NULL,NULL,NULL,NULL,'email') a
    JOIN public.subscribers x ON x.id=a.subscriber_id WHERE x.email='ci-no-consent@example.invalid';
  RAISE NOTICE 'Baseline missing consent removed: %, eligible after attested reimport: %',was_removed,eligible;
  INSERT INTO public.subscribers(id,workspace_id,email,confirmed,consent_email_marketing,suppressed,created_at)
    VALUES(gen_random_uuid(),w,'ci-guard@example.invalid',true,false,false,now());
  DELETE FROM public.subscribers WHERE workspace_id=w AND email='ci-guard@example.invalid'
    AND suppressed=false AND consent_email_marketing=true;
  IF FOUND THEN RAISE EXCEPTION 'candidate delete lost missing consent'; END IF;
  INSERT INTO public.subscribers(workspace_id,email,confirmed,consent_email_marketing,suppressed,consented_at,created_at)
    VALUES(w,'ci-guard@example.invalid',true,true,false,now(),now())
    ON CONFLICT(workspace_id,email) DO NOTHING;
  IF FOUND THEN RAISE EXCEPTION 'candidate allowed attested reimport'; END IF;
END $$;
ROLLBACK TO reimport_baseline;
RELEASE SAVEPOINT reimport_baseline;

-- Only inside the rolled-back disposable test. No changes to deployed imports.
CREATE UNIQUE INDEX test_workspace_email_key ON public.subscribers
  (workspace_id, lower(btrim(email))) WHERE nullif(btrim(email),'') IS NOT NULL;
INSERT INTO public.clients (id,org_id,name,slug)
VALUES ('f0000000-0000-4000-8000-000000000009','f0000000-0000-4000-8000-000000000001','Separate workspace','ci-reimport-other');
SET LOCAL ROLE service_role;
DO $$
DECLARE
  w uuid := 'f0000000-0000-4000-8000-000000000002';
  s uuid := 'f0000000-0000-4000-8000-000000000003';
  failed_column text;
  j uuid := gen_random_uuid();
BEGIN
  IF has_function_privilege('anon','public.test_erase_contact(uuid,uuid,text)','EXECUTE')
     OR has_function_privilege('authenticated','public.test_erase_contact(uuid,uuid,text)','EXECUTE')
  THEN RAISE EXCEPTION 'unexpected execute privilege'; END IF;
  IF public.test_erase_contact(gen_random_uuid(),s,'fixture') IS DISTINCT FROM 'missing'
  THEN RAISE EXCEPTION 'scope failure'; END IF;
  INSERT INTO public.campaign_jobs(id,campaign_id,workspace_id,total)
    VALUES(j,'f0000000-0000-4000-8000-000000000004',w,1);
  INSERT INTO public.campaign_job_recipients(job_id,subscriber_id,workspace_id) VALUES(j,s,w);
  IF public.test_erase_contact(w,s,'fixture') IS DISTINCT FROM 'review'
  THEN RAISE EXCEPTION 'pending recipient ignored'; END IF;
  UPDATE public.campaign_job_recipients SET dispatch_started_at=now() WHERE job_id=j AND subscriber_id=s;
  IF public.test_erase_contact(w,s,'fixture') IS DISTINCT FROM 'review'
    OR NOT EXISTS (SELECT FROM public.campaign_job_recipients WHERE job_id=j AND subscriber_id=s
      AND status='pending' AND dispatch_started_at IS NOT NULL)
  THEN RAISE EXCEPTION 'uncertain dispatch lost'; END IF;
  DELETE FROM public.campaign_jobs WHERE id=j;
  UPDATE public.subscribers SET consent_email_marketing=false WHERE id=s;
  IF public.test_erase_contact(w,s,'fixture') IS DISTINCT FROM 'review'
  THEN RAISE EXCEPTION 'opt-out ignored'; END IF;
  UPDATE public.subscribers SET consent_email_marketing=true WHERE id=s;
  UPDATE public.subscribers SET suppressed=true WHERE id=s;
  IF public.test_erase_contact(w,s,'fixture') IS DISTINCT FROM 'review'
  THEN RAISE EXCEPTION 'suppression lost'; END IF;
  -- Mirror both CSV routes' insert-only conflict policy with fresh attestation.
  UPDATE public.subscribers SET consent_email_marketing=false, suppressed_reason='unsubscribe' WHERE id=s;
  INSERT INTO public.subscribers(workspace_id,email,confirmed,consent_email_marketing,suppressed,consented_at,created_at)
    VALUES(w,'ci-webhook@example.invalid',true,true,false,now(),now())
    ON CONFLICT(workspace_id,email) DO NOTHING;
  IF FOUND OR NOT EXISTS (SELECT FROM public.subscribers WHERE id=s AND workspace_id=w
      AND suppressed AND suppressed_reason='unsubscribe' AND consent_email_marketing IS FALSE)
  THEN RAISE EXCEPTION 'reimport lost unsubscribe'; END IF;
  INSERT INTO public.campaign_jobs(id,campaign_id,workspace_id,total)
    VALUES(j,'f0000000-0000-4000-8000-000000000004',w,1);
  IF public.enqueue_campaign_recipients(j,w) IS DISTINCT FROM 0
  THEN RAISE EXCEPTION 'expected no eligible recipients'; END IF;
  IF EXISTS (SELECT FROM public.campaign_job_recipients WHERE job_id=j)
  THEN RAISE EXCEPTION 'reimport queued an unsubscribed address'; END IF;
  DELETE FROM public.campaign_jobs WHERE id=j;
  -- Test a normalized conflict target separately from the existing CSV code.
  UPDATE public.subscribers SET email='CI-WebHook@Example.invalid' WHERE id=s;
  INSERT INTO public.subscribers(workspace_id,email,confirmed,consent_email_marketing,suppressed,consented_at,created_at)
    VALUES(w,'ci-webhook@example.invalid',true,true,false,now(),now()),
          (w,'ci-webhook+tour@example.invalid',true,true,false,now(),now()),
          ('f0000000-0000-4000-8000-000000000009','ci-webhook@example.invalid',true,true,false,now(),now())
    ON CONFLICT (workspace_id, lower(btrim(email))) WHERE nullif(btrim(email),'') IS NOT NULL DO NOTHING;
  IF (SELECT count(*) FROM public.subscribers WHERE workspace_id=w
      AND lower(btrim(email))='ci-webhook@example.invalid') <> 1
    OR NOT EXISTS (SELECT FROM public.subscribers WHERE id=s AND email='CI-WebHook@Example.invalid'
      AND suppressed AND suppressed_reason='unsubscribe' AND consent_email_marketing IS FALSE)
    OR NOT EXISTS (SELECT FROM public.subscribers WHERE workspace_id='f0000000-0000-4000-8000-000000000009'
      AND email='ci-webhook@example.invalid' AND NOT suppressed)
  THEN RAISE EXCEPTION 'case or workspace mismatch'; END IF;
  INSERT INTO public.campaign_jobs(id,campaign_id,workspace_id,total)
    VALUES(j,'f0000000-0000-4000-8000-000000000004',w,1);
  IF public.enqueue_campaign_recipients(j,w) IS DISTINCT FROM 1
  THEN RAISE EXCEPTION 'expected one eligible recipient'; END IF;
  -- Inspect the new rows in a fresh statement after enqueue has completed.
  IF NOT EXISTS (SELECT FROM public.campaign_job_recipients r JOIN public.subscribers x
      ON x.id=r.subscriber_id WHERE r.job_id=j AND x.workspace_id=w AND x.email='ci-webhook+tour@example.invalid')
  THEN RAISE EXCEPTION 'expected only the distinct plus address'; END IF;
  DELETE FROM public.campaign_jobs WHERE id=j;
  UPDATE public.subscribers SET email='ci-webhook@example.invalid' WHERE id=s;
  -- Reset only this synthetic fixture for the rollback assertions.
  UPDATE public.subscribers SET suppressed=false, suppressed_reason=NULL, consent_email_marketing=true WHERE id=s;
  BEGIN
    PERFORM public.test_erase_contact(w,s,NULL);
    RAISE EXCEPTION 'expected audit failure';
  EXCEPTION WHEN not_null_violation THEN
    GET STACKED DIAGNOSTICS failed_column = COLUMN_NAME;
    IF failed_column IS DISTINCT FROM 'admin_username' THEN RAISE; END IF;
  END;
  IF NOT EXISTS (SELECT FROM public.subscribers WHERE id=s AND workspace_id=w)
    OR NOT EXISTS (SELECT FROM public.campaign_events WHERE subscriber_id=s AND email='ci-webhook@example.invalid'
      AND url='https://example.invalid/private' AND metadata='{"private":true}')
    OR EXISTS (SELECT FROM public.gdpr_audit_events WHERE subscriber_id=s AND action='delete')
  THEN RAISE EXCEPTION 'partial mutation'; END IF;
  IF public.test_erase_contact(w,s,'fixture') IS DISTINCT FROM 'deleted'
  THEN RAISE EXCEPTION 'delete failed'; END IF;
  IF public.test_erase_contact(w,s,'fixture') IS DISTINCT FROM 'missing'
  THEN RAISE EXCEPTION 'repeat succeeded'; END IF;
  IF EXISTS (SELECT FROM public.subscribers WHERE id=s)
    OR NOT EXISTS (SELECT FROM public.campaign_events WHERE workspace_id=w AND subscriber_id IS NULL
      AND email='deleted@redacted.local' AND url IS NULL AND metadata='{"gdpr_erased":true}')
    OR (SELECT count(*) FROM public.gdpr_audit_events WHERE subscriber_id=s AND action='delete') <> 1
    OR NOT EXISTS (SELECT FROM public.gdpr_audit_events WHERE subscriber_id=s AND workspace_id=w
      AND action='delete' AND subscriber_email IS NULL AND admin_username='fixture')
  THEN RAISE EXCEPTION 'incorrect final state'; END IF;
END $$;

