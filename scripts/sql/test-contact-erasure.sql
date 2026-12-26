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
  failed_job uuid := gen_random_uuid();
  peer uuid := gen_random_uuid();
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
  -- Exercise marker rollback and workspace isolation, then restore the existing fixture.
  BEGIN
    BEGIN
      PERFORM public.test_erase_contact(w,s,NULL);
      RAISE EXCEPTION 'audit failure expected';
    EXCEPTION WHEN not_null_violation THEN
      GET STACKED DIAGNOSTICS failed_column = COLUMN_NAME;
      IF failed_column IS DISTINCT FROM 'admin_username' THEN RAISE; END IF;
    END;
    IF EXISTS (SELECT FROM ci_optout.blocks) OR NOT EXISTS (SELECT FROM public.subscribers WHERE id=s AND suppressed)
      THEN RAISE EXCEPTION 'opt-out rollback failed'; END IF;
    IF public.test_erase_contact(w,s,'fixture') IS DISTINCT FROM 'deleted'
      THEN RAISE EXCEPTION 'explicit unsubscribe erasure failed'; END IF;
    IF EXISTS (SELECT FROM public.subscribers WHERE id=s)
       OR (SELECT count(*) FROM ci_optout.blocks WHERE workspace_id=w AND octet_length(fingerprint)=32) <> 1
       OR ci_optout.try_import(w,'CI-Webhook@Example.invalid') <> 'blocked'
       OR ci_optout.try_import(w,'ci-webhook@example.invalid') <> 'blocked'
       OR ci_optout.try_import(w,'ci-webhook+different@example.invalid') <> 'inserted'
       OR ci_optout.tag(w,'ci-webhook@example.invalid')=ci_optout.tag('f0000000-0000-4000-8000-000000000009','ci-webhook@example.invalid')
      THEN RAISE EXCEPTION 'opt-out scope mismatch'; END IF;
    BEGIN
      UPDATE public.subscribers SET email='ci-webhook@example.invalid'
        WHERE workspace_id=w AND email='ci-webhook+different@example.invalid';
      RAISE EXCEPTION 'address change bypassed unsubscribe';
    EXCEPTION WHEN SQLSTATE 'Z0095' THEN NULL;
    END;
    RAISE SQLSTATE 'Z0096' USING MESSAGE='restore fixtures';
  EXCEPTION WHEN SQLSTATE 'Z0096' THEN NULL;
  END;
  -- Reset only this synthetic fixture for the rollback assertions.
  UPDATE public.subscribers SET suppressed=false, suppressed_reason=NULL, consent_email_marketing=true WHERE id=s;
  INSERT INTO public.campaign_jobs(id,campaign_id,workspace_id,total,status)
    VALUES(j,'f0000000-0000-4000-8000-000000000004',w,2,'sending');
  INSERT INTO public.campaign_job_recipients(job_id,subscriber_id,workspace_id,status,error)
    VALUES(j,s,w,'sent',NULL),(j,peer,w,'failed','peer');
  IF public.test_erase_contact(w,s,'fixture') IS DISTINCT FROM 'review'
    THEN RAISE EXCEPTION 'open job accepted'; END IF;
  UPDATE public.campaign_jobs SET status='complete',completed_at=now(),sent_so_far=1 WHERE id=j;
  INSERT INTO public.campaign_jobs(id,workspace_id,total,status,completed_at)
    VALUES(failed_job,w,1,'failed',now());
  INSERT INTO public.campaign_job_recipients(job_id,subscriber_id,workspace_id,status,error)
    VALUES(failed_job,s,w,'failed','ci-webhook@example.invalid');
  IF public.test_erase_contact(w,s,'fixture') IS DISTINCT FROM 'review'
    THEN RAISE EXCEPTION 'missing campaign ownership ignored'; END IF;
  UPDATE public.campaign_jobs SET campaign_id='f0000000-0000-4000-8000-000000000004' WHERE id=failed_job;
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
    OR (SELECT count(*) FROM public.campaign_job_recipients WHERE subscriber_id=s) <> 2
    OR NOT EXISTS (SELECT FROM public.campaign_job_recipients WHERE job_id=failed_job AND subscriber_id=s AND error='ci-webhook@example.invalid')
  THEN RAISE EXCEPTION 'partial mutation'; END IF;
  IF public.test_erase_contact(w,s,'fixture') IS DISTINCT FROM 'deleted'
  THEN RAISE EXCEPTION 'delete failed'; END IF;
  IF public.test_erase_contact(w,s,'fixture') IS DISTINCT FROM 'missing'
  THEN RAISE EXCEPTION 'repeat succeeded'; END IF;
  IF EXISTS (SELECT FROM public.campaign_job_recipients WHERE subscriber_id=s)
    OR (SELECT count(DISTINCT subscriber_id) FROM public.campaign_job_recipients
        WHERE job_id IN (j,failed_job) AND subscriber_id<>peer AND error IS NULL) <> 2
    OR NOT EXISTS (SELECT FROM public.campaign_job_recipients WHERE job_id=j AND subscriber_id=peer AND error='peer')
    OR NOT EXISTS (SELECT FROM public.campaign_job_progress(j) WHERE pending=0 AND sent=1 AND failed=1)
    OR NOT EXISTS (SELECT FROM public.campaign_job_progress(failed_job) WHERE pending=0 AND sent=0 AND failed=1)
    THEN RAISE EXCEPTION 'delivery history or totals incorrect'; END IF;
  IF EXISTS (SELECT FROM public.subscribers WHERE id=s)
    OR NOT EXISTS (SELECT FROM public.campaign_events WHERE workspace_id=w AND subscriber_id IS NULL
      AND email='deleted@redacted.local' AND url IS NULL AND metadata='{"gdpr_erased":true}')
    OR (SELECT count(*) FROM public.gdpr_audit_events WHERE subscriber_id=s AND action='delete') <> 1
    OR NOT EXISTS (SELECT FROM public.gdpr_audit_events WHERE subscriber_id=s AND workspace_id=w
      AND action='delete' AND subscriber_email IS NULL AND admin_username='fixture')
  THEN RAISE EXCEPTION 'incorrect final state'; END IF;
END $$;

