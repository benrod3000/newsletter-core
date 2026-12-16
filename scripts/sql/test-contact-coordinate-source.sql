\set ON_ERROR_STOP on
BEGIN;
INSERT INTO public.organizations (id,name) VALUES ('f1000000-0000-4000-8000-000000000001','CI source fixture');
INSERT INTO public.clients (id,org_id,name,slug) VALUES ('f1000000-0000-4000-8000-000000000002','f1000000-0000-4000-8000-000000000001','CI source fixture','ci-source-fixture');
SET LOCAL ROLE service_role;
INSERT INTO public.subscribers (id,workspace_id,email,latitude,longitude,coordinate_source)
VALUES ('f1000000-0000-4000-8000-000000000003','f1000000-0000-4000-8000-000000000002','ci-source@example.invalid',0,0,'ip_estimate');
DO $test$
DECLARE sid uuid := 'f1000000-0000-4000-8000-000000000003';
BEGIN
 IF NOT EXISTS (SELECT 1 FROM public.subscribers WHERE id=sid AND coordinate_source='ip_estimate') THEN RAISE EXCEPTION 'Source not recorded'; END IF;
 UPDATE public.subscribers SET first_name='Test' WHERE id=sid;
 IF NOT EXISTS (SELECT 1 FROM public.subscribers WHERE id=sid AND coordinate_source='ip_estimate') THEN RAISE EXCEPTION 'Unrelated update lost source'; END IF;
 UPDATE public.subscribers SET latitude=1 WHERE id=sid;
 IF NOT EXISTS (SELECT 1 FROM public.subscribers WHERE id=sid AND coordinate_source IS NULL) THEN RAISE EXCEPTION 'Stale source survived'; END IF;
 UPDATE public.subscribers SET coordinate_source='browser_reported' WHERE id=sid;
 IF NOT EXISTS (SELECT 1 FROM public.subscribers WHERE id=sid AND coordinate_source IS NULL) THEN RAISE EXCEPTION 'Historical coordinate relabeled'; END IF;
 UPDATE public.subscribers SET latitude=2,longitude=3,coordinate_source='browser_reported' WHERE id=sid;
 IF NOT EXISTS (SELECT 1 FROM public.subscribers WHERE id=sid AND coordinate_source='browser_reported') THEN RAISE EXCEPTION 'New source not recorded'; END IF;
 UPDATE public.subscribers SET longitude=NULL WHERE id=sid;
 IF NOT EXISTS (SELECT 1 FROM public.subscribers WHERE id=sid AND coordinate_source IS NULL) THEN RAISE EXCEPTION 'Incomplete coordinate retained source'; END IF;
END $test$;
RESET ROLE;
ROLLBACK;
