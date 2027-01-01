\set ON_ERROR_STOP on
CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE service_role NOLOGIN;
CREATE TABLE public.subscribers (
 id uuid PRIMARY KEY, workspace_id uuid NOT NULL, email text NOT NULL,
 created_at timestamptz NOT NULL, consented_at timestamptz,
 suppressed boolean NOT NULL DEFAULT false, suppressed_reason text,
 suppressed_at timestamptz, consent_email_marketing boolean NOT NULL DEFAULT true
);
CREATE TABLE public.campaigns (id uuid PRIMARY KEY, workspace_id uuid NOT NULL, channel text NOT NULL DEFAULT 'email');
CREATE TABLE public.campaign_events (
 id uuid PRIMARY KEY, workspace_id uuid NOT NULL, campaign_id uuid REFERENCES public.campaigns(id),
 subscriber_id uuid REFERENCES public.subscribers(id), email text, channel text,
 event_type text, occurred_at timestamptz, metadata jsonb
);
GRANT SELECT, UPDATE ON public.subscribers TO service_role;
GRANT SELECT, UPDATE ON public.campaigns TO service_role;
GRANT SELECT, INSERT ON public.campaign_events TO service_role;
\ir atomic-provider-event.sql
INSERT INTO public.subscribers (id, workspace_id, email, created_at, consented_at)
VALUES ('00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000002','test@example.com',now()-interval '10 days',now()-interval '2 days');
INSERT INTO public.campaigns VALUES ('00000000-0000-0000-0000-000000000003','00000000-0000-0000-0000-000000000002','email');
CREATE FUNCTION public.test_event(e uuid, kind text, occurred timestamptz, campaign uuid DEFAULT '00000000-0000-0000-0000-000000000003', workspace uuid DEFAULT '00000000-0000-0000-0000-000000000002') RETURNS text
LANGUAGE sql AS $$ SELECT public.process_provider_suppression(e,workspace,campaign,'00000000-0000-0000-0000-000000000001','test@example.com',kind,occurred) $$;
REVOKE ALL ON FUNCTION public.test_event(uuid,text,timestamptz,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.test_event(uuid,text,timestamptz,uuid,uuid) TO service_role;
DO $$
BEGIN
 IF has_function_privilege('anon','public.process_provider_suppression(uuid,uuid,uuid,uuid,text,text,timestamptz)','EXECUTE')
 OR has_function_privilege('authenticated','public.process_provider_suppression(uuid,uuid,uuid,uuid,text,text,timestamptz)','EXECUTE') THEN RAISE EXCEPTION 'public execution permitted'; END IF;
 IF NOT has_function_privilege('service_role','public.process_provider_suppression(uuid,uuid,uuid,uuid,text,text,timestamptz)','EXECUTE') THEN RAISE EXCEPTION 'service role denied'; END IF;
END $$;
SET ROLE service_role;
DO $$
DECLARE
  t timestamptz := now()-interval '1 day';
  joined timestamptz;
  kind text;
  late uuid;
BEGIN
 SELECT created_at INTO STRICT joined FROM public.subscribers;
 FOREACH kind IN ARRAY ARRAY['unsubscribe','complaint','bounce'] LOOP
   late := gen_random_uuid();
   IF public.test_event(late,kind,joined - interval '1 microsecond',NULL) IS DISTINCT FROM 'stale'
     OR public.test_event(late,kind,joined - interval '1 microsecond',NULL) IS DISTINCT FROM 'stale'
     THEN RAISE EXCEPTION 'unexpected pre-signup outcome for %',kind; END IF;
 END LOOP;
 IF EXISTS (SELECT FROM public.campaign_events)
   OR EXISTS (SELECT FROM public.subscribers WHERE suppressed OR NOT consent_email_marketing)
   THEN RAISE EXCEPTION 'pre-signup event changed history or consent'; END IF;
 IF public.test_event('00000000-0000-0000-0000-000000000010','bounce',t) <> 'applied' THEN RAISE EXCEPTION 'bounce not applied'; END IF;
 IF public.test_event('00000000-0000-0000-0000-000000000011','unsubscribe',t) <> 'applied' THEN RAISE EXCEPTION 'unsubscribe not applied'; END IF;
 IF EXISTS(SELECT 1 FROM public.subscribers WHERE consent_email_marketing OR NOT suppressed OR suppressed_reason <> 'bounce') THEN RAISE EXCEPTION 'consent or suppression inconsistent'; END IF;
 UPDATE public.subscribers SET suppressed=false,suppressed_reason=null,suppressed_at=null,consent_email_marketing=true,consented_at=now();
 IF public.test_event('00000000-0000-0000-0000-000000000010','bounce',t) <> 'duplicate' THEN RAISE EXCEPTION 'replay not recognized'; END IF;
 IF public.test_event('00000000-0000-0000-0000-000000000012','unsubscribe',t) <> 'stale' THEN RAISE EXCEPTION 'stale consent event applied'; END IF;
 IF EXISTS(SELECT 1 FROM public.subscribers WHERE suppressed OR NOT consent_email_marketing) THEN RAISE EXCEPTION 'newer consent lost'; END IF;
 IF public.test_event('00000000-0000-0000-0000-000000000013','complaint',now(),NULL,'00000000-0000-0000-0000-000000000099') <> 'unattributable' THEN RAISE EXCEPTION 'wrong tenant accepted'; END IF;
 IF public.test_event('00000000-0000-0000-0000-000000000014','complaint',now(),NULL) <> 'applied' THEN RAISE EXCEPTION 'campaignless receipt missing'; END IF;
 IF public.test_event('00000000-0000-0000-0000-000000000014','complaint',now(),NULL) <> 'duplicate' THEN RAISE EXCEPTION 'campaignless replay accepted'; END IF;
 IF (SELECT count(*) FROM public.campaign_events) <> 4 THEN RAISE EXCEPTION 'unexpected receipt count'; END IF;
END $$;
RESET ROLE;
-- An event exactly at creation is attributable, even without a consent timestamp.
BEGIN;
UPDATE public.subscribers SET consented_at=NULL,suppressed=false,suppressed_reason=null,suppressed_at=null;
SET LOCAL ROLE service_role;
DO $$
DECLARE joined timestamptz;
BEGIN
 SELECT created_at INTO STRICT joined FROM public.subscribers;
 IF public.test_event(gen_random_uuid(),'unsubscribe',joined) IS DISTINCT FROM 'applied'
   THEN RAISE EXCEPTION 'signup boundary withdrawal ignored'; END IF;
 IF NOT EXISTS (SELECT FROM public.subscribers WHERE suppressed AND NOT consent_email_marketing)
   THEN RAISE EXCEPTION 'signup boundary consent not revoked'; END IF;
END $$;
ROLLBACK;
UPDATE public.subscribers SET suppressed=false,suppressed_reason=null,suppressed_at=null,consent_email_marketing=true;
ALTER TABLE public.subscribers ADD CONSTRAINT test_injected_failure CHECK (suppressed_reason IS DISTINCT FROM 'complaint');
SET ROLE service_role;
DO $$
BEGIN
 BEGIN
   PERFORM public.test_event('00000000-0000-0000-0000-000000000015','complaint',now());
   RAISE EXCEPTION 'expected injected update failure';
 EXCEPTION WHEN check_violation THEN NULL;
 END;
 IF EXISTS(SELECT 1 FROM public.campaign_events WHERE id='00000000-0000-0000-0000-000000000015') THEN RAISE EXCEPTION 'receipt survived rollback'; END IF;
 IF EXISTS(SELECT 1 FROM public.subscribers WHERE suppressed) THEN RAISE EXCEPTION 'suppression survived rollback'; END IF;
END $$;
RESET ROLE;
ALTER TABLE public.subscribers DROP CONSTRAINT test_injected_failure;
