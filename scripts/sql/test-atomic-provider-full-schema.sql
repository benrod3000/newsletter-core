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
SET LOCAL ROLE service_role;
DO $$
DECLARE
  w uuid := 'f0000000-0000-4000-8000-000000000002';
  s uuid := 'f0000000-0000-4000-8000-000000000003';
  c uuid := 'f0000000-0000-4000-8000-000000000004';
  e uuid := 'f0000000-0000-4000-8000-000000000005';
  u uuid := 'f0000000-0000-4000-8000-000000000006';
  old_event timestamptz := now()-interval '1 day';
BEGIN
  IF public.process_provider_suppression(e,w,c,s,'ci-webhook@example.invalid','bounce',old_event) IS DISTINCT FROM 'applied' THEN
    RAISE EXCEPTION 'bounce failed against full schema';
  END IF;
  IF public.process_provider_suppression(e,w,c,s,'ci-webhook@example.invalid','bounce',old_event) IS DISTINCT FROM 'duplicate' THEN
    RAISE EXCEPTION 'duplicate accepted against full schema';
  END IF;
  IF public.process_provider_suppression(u,w,NULL,s,'ci-webhook@example.invalid','unsubscribe',old_event) IS DISTINCT FROM 'applied' THEN
    RAISE EXCEPTION 'campaignless unsubscribe failed';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.subscribers WHERE id=s AND suppressed AND NOT consent_email_marketing AND suppressed_reason='bounce') THEN
    RAISE EXCEPTION 'subscriber suppression or consent wrong';
  END IF;
  IF (SELECT count(*) FROM public.campaign_events WHERE id IN (e,u)) <> 2 THEN
    RAISE EXCEPTION 'wrong receipt count';
  END IF;
  UPDATE public.subscribers SET suppressed=false,suppressed_reason=NULL,suppressed_at=NULL,consent_email_marketing=true,consented_at=now() WHERE id=s;
  IF public.process_provider_suppression(e,w,c,s,'ci-webhook@example.invalid','bounce',old_event) IS DISTINCT FROM 'duplicate' THEN
    RAISE EXCEPTION 'replay after consent not ignored';
  END IF;
  IF public.process_provider_suppression('f0000000-0000-4000-8000-000000000007',w,c,s,'ci-webhook@example.invalid','complaint',old_event) IS DISTINCT FROM 'stale' THEN
    RAISE EXCEPTION 'stale event not ignored';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.subscribers WHERE id=s AND NOT suppressed AND consent_email_marketing) THEN
    RAISE EXCEPTION 'new consent lost';
  END IF;
END $$;
RESET ROLE;
ROLLBACK;
