\set ON_ERROR_STOP on
BEGIN;
-- Synthetic records, only in disposable local Supabase. No provider calls.
INSERT INTO public.organizations (id,name)
VALUES ('f0000000-0000-4000-8000-000000000001','CI webhook fixture');
INSERT INTO public.clients (id,org_id,name,slug)
VALUES ('f0000000-0000-4000-8000-000000000002','f0000000-0000-4000-8000-000000000001','CI webhook fixture','ci-webhook-fixture');
INSERT INTO public.widgets(id,workspace_id,name,slug)
VALUES ('f0000000-0000-4000-8000-000000000003','f0000000-0000-4000-8000-000000000002','Tour','tour-ci');
INSERT INTO public.widget_events(widget_id,workspace_id,event_type,link_source,created_contact,occurred_at)
SELECT id,workspace_id,v.kind,v.source,v.created,v.stamp::timestamptz FROM public.widgets CROSS JOIN
(VALUES ('submission','instagram-story',true,'2026-12-01'),('submission','instagram-story',false,'2026-12-02'),('submission',NULL,NULL,'2026-12-02'),
 ('impression',NULL,NULL,'2026-12-02'),('submission','qr',true,'2026-12-03')) v(kind,source,created,stamp)
WHERE id='f0000000-0000-4000-8000-000000000003';
WITH added AS (
  INSERT INTO public.subscribers(workspace_id,email,city,region,country,created_at)
  SELECT 'f0000000-0000-4000-8000-000000000002','fan'||i||'@example.invalid',
    CASE WHEN i<=5 THEN 'Los Angeles' ELSE 'Vista' END,'CA','US',now()
  FROM generate_series(1,9) i RETURNING id,workspace_id
)
INSERT INTO public.widget_events(widget_id,workspace_id,event_type,link_source,created_contact,subscriber_id,occurred_at)
SELECT 'f0000000-0000-4000-8000-000000000003',workspace_id,'submission','website',true,id,'2026-12-03' FROM added;
SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claims = '{"role":"authenticated","workspace_id":"f0000000-0000-4000-8000-000000000002"}';
DO $$
BEGIN
 IF public.form_link_counts('f0000000-0000-4000-8000-000000000002','2026-12-01','2026-12-03')
 IS DISTINCT FROM '{"f0000000-0000-4000-8000-000000000003":{"instagram-story":{"total":2,"new":1,"existing":1,"unknown":0,"cities":[]},"untagged":{"total":1,"new":0,"existing":0,"unknown":1,"cities":[]}}}'::jsonb
 THEN RAISE EXCEPTION 'wrong link counts'; END IF;
 IF public.form_link_counts('f0000000-0000-4000-8000-000000000002','2026-12-03','2026-12-04')
    #> '{f0000000-0000-4000-8000-000000000003,website,cities}'
    IS DISTINCT FROM '[{"name":"Los Angeles, CA, US","count":5}]'::jsonb
 THEN RAISE EXCEPTION 'city threshold or workspace visibility failed'; END IF;
END $$;
SET LOCAL request.jwt.claims = '{"role":"authenticated","workspace_id":"f0000000-0000-4000-8000-000000000009"}';
DO $$
BEGIN
 IF public.form_link_counts('f0000000-0000-4000-8000-000000000002',NULL,'2026-12-04')
 IS DISTINCT FROM '{}'::jsonb THEN RAISE EXCEPTION 'workspace isolation failed'; END IF;
END $$;
ROLLBACK;
