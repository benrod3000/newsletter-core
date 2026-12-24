\set ON_ERROR_STOP on
BEGIN;
-- Synthetic records, only in disposable local Supabase. No provider calls.
INSERT INTO public.organizations (id,name)
VALUES ('f0000000-0000-4000-8000-000000000001','CI webhook fixture');
INSERT INTO public.clients (id,org_id,name,slug)
VALUES ('f0000000-0000-4000-8000-000000000002','f0000000-0000-4000-8000-000000000001','CI webhook fixture','ci-webhook-fixture');
INSERT INTO public.widgets(id,workspace_id,name,slug)
VALUES ('f0000000-0000-4000-8000-000000000003','f0000000-0000-4000-8000-000000000002','Tour','tour-ci');
INSERT INTO public.widget_events(widget_id,workspace_id,event_type,link_source,occurred_at)
SELECT id,workspace_id,v.kind,v.source,v.stamp::timestamptz FROM public.widgets CROSS JOIN
(VALUES ('submission','instagram-story','2026-12-01'),('submission',NULL,'2026-12-02'),
 ('impression',NULL,'2026-12-02'),('submission','qr','2026-12-03')) v(kind,source,stamp)
WHERE id='f0000000-0000-4000-8000-000000000003';
SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claims = '{"role":"authenticated","workspace_id":"f0000000-0000-4000-8000-000000000002"}';
DO $$
BEGIN
 IF public.form_link_counts('f0000000-0000-4000-8000-000000000002','2026-12-01','2026-12-03')
 IS DISTINCT FROM '{"f0000000-0000-4000-8000-000000000003":{"instagram-story":1,"untagged":1}}'::jsonb
 THEN RAISE EXCEPTION 'wrong link counts'; END IF;
END $$;
SET LOCAL request.jwt.claims = '{"role":"authenticated","workspace_id":"f0000000-0000-4000-8000-000000000009"}';
DO $$
BEGIN
 IF public.form_link_counts('f0000000-0000-4000-8000-000000000002',NULL,'2026-12-04')
 IS DISTINCT FROM '{}'::jsonb THEN RAISE EXCEPTION 'workspace isolation failed'; END IF;
END $$;
ROLLBACK;
