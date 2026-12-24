\set ON_ERROR_STOP on
BEGIN;
-- Synthetic records, only in disposable local Supabase. No provider calls.
INSERT INTO public.organizations (id,name)
VALUES ('f0000000-0000-4000-8000-000000000001','CI webhook fixture');
INSERT INTO public.clients (id,org_id,name,slug)
VALUES ('f0000000-0000-4000-8000-000000000002','f0000000-0000-4000-8000-000000000001','CI webhook fixture','ci-webhook-fixture');
INSERT INTO public.subscribers (id,workspace_id,email,created_at,consented_at,consent_email_marketing,confirmed,suppressed)
VALUES ('f0000000-0000-4000-8000-000000000003','f0000000-0000-4000-8000-000000000002','ci-webhook@example.invalid',now()-interval '10 days',now()-interval '2 days',true,true,false);
INSERT INTO public.campaigns (id,workspace_id,subject,editor_html,channel)
VALUES ('f0000000-0000-4000-8000-000000000004','f0000000-0000-4000-8000-000000000002','CI webhook fixture','<p>Fixture</p>','email');

-- Disposable proof only. No migration, API binding or persistent function.
INSERT INTO public.campaign_events(workspace_id,subscriber_id,campaign_id,email,event_type,url,metadata)
SELECT workspace_id,id,'f0000000-0000-4000-8000-000000000004',email,'click','https://example.invalid/private','{"private":true}'
FROM public.subscribers WHERE id='f0000000-0000-4000-8000-000000000003';

CREATE FUNCTION public.test_erase_contact(w uuid,s uuid,actor text)
RETURNS text LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
DECLARE contact public.subscribers%ROWTYPE;
BEGIN
  SELECT * INTO contact FROM public.subscribers WHERE workspace_id=w AND id=s FOR UPDATE;
  IF NOT FOUND THEN RETURN 'missing'; END IF;
  IF contact.suppressed IS NOT FALSE OR contact.consent_email_marketing IS NOT TRUE
     OR EXISTS (SELECT FROM public.campaign_job_recipients WHERE subscriber_id=s)
     OR EXISTS (SELECT FROM public.campaign_events WHERE subscriber_id=s AND workspace_id IS DISTINCT FROM w)
  THEN RETURN 'review'; END IF;
  UPDATE public.campaign_events SET email='deleted@redacted.local',url=NULL,metadata='{"gdpr_erased":true}'
    WHERE workspace_id=w AND subscriber_id=s;
  DELETE FROM public.subscribers WHERE workspace_id=w AND id=s;
  IF NOT FOUND THEN RAISE EXCEPTION 'contact deletion failed'; END IF;
  INSERT INTO public.gdpr_audit_events(action,workspace_id,subscriber_id,admin_username,admin_role)
    VALUES ('delete',w,s,actor,'owner');
  IF NOT FOUND THEN RAISE EXCEPTION 'missing audit'; END IF;
  RETURN 'deleted';
END $$;
REVOKE ALL ON FUNCTION public.test_erase_contact(uuid,uuid,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.test_erase_contact(uuid,uuid,text) TO service_role;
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
  UPDATE public.subscribers SET suppressed=false WHERE id=s;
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
ROLLBACK;
