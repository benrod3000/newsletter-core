-- Synthetic records, only in disposable local Supabase. No provider calls.
INSERT INTO public.organizations (id,name)
VALUES ('f0000000-0000-4000-8000-000000000001','CI webhook fixture');
INSERT INTO public.clients (id,org_id,name,slug)
VALUES ('f0000000-0000-4000-8000-000000000002','f0000000-0000-4000-8000-000000000001','CI webhook fixture','ci-webhook-fixture');
INSERT INTO public.subscribers (id,workspace_id,email,created_at,consented_at,consent_email_marketing,confirmed,suppressed)
VALUES ('f0000000-0000-4000-8000-000000000003','f0000000-0000-4000-8000-000000000002','ci-webhook@example.invalid',now()-interval '10 days',now()-interval '2 days',true,true,false);
INSERT INTO public.campaigns (id,workspace_id,subject,editor_html,channel)
VALUES ('f0000000-0000-4000-8000-000000000004','f0000000-0000-4000-8000-000000000002','CI webhook fixture','<p>Fixture</p>','email');

-- Disposable CI database only.
INSERT INTO public.campaign_events(workspace_id,subscriber_id,campaign_id,email,event_type,url,metadata)
SELECT workspace_id,id,'f0000000-0000-4000-8000-000000000004',email,'click','https://example.invalid/private','{"private":true}'
FROM public.subscribers WHERE id='f0000000-0000-4000-8000-000000000003';

CREATE FUNCTION public.test_erase_contact(w uuid,s uuid,actor text)
RETURNS text LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
DECLARE contact public.subscribers%ROWTYPE;
BEGIN
  SELECT * INTO contact FROM public.subscribers WHERE workspace_id=w AND id=s FOR UPDATE;
  IF NOT FOUND THEN RETURN 'missing'; END IF;
  -- Freeze the job and recipient together while checking the final outcome.
  PERFORM 1 FROM public.campaign_job_recipients r JOIN public.campaign_jobs j ON j.id=r.job_id
    WHERE r.subscriber_id=s ORDER BY j.id FOR UPDATE OF j,r;
  IF contact.suppressed IS NOT FALSE OR contact.consent_email_marketing IS NOT TRUE
     OR contact.email IS NULL OR btrim(contact.email)=''
     OR EXISTS (
       SELECT FROM public.widget_submissions f
       LEFT JOIN public.widgets widget ON widget.id=f.widget_id
       WHERE (f.subscriber_id=s AND (f.workspace_id IS DISTINCT FROM w
         OR widget.workspace_id IS DISTINCT FROM w
         OR lower(btrim(f.email)) IS DISTINCT FROM lower(btrim(contact.email))))
       OR (f.workspace_id=w AND lower(btrim(f.email))=lower(btrim(contact.email))
         AND f.subscriber_id IS DISTINCT FROM s)
     )
     OR EXISTS (SELECT FROM public.widget_events e LEFT JOIN public.widgets f ON f.id=e.widget_id
       WHERE e.subscriber_id=s AND (e.workspace_id IS DISTINCT FROM w OR f.workspace_id IS DISTINCT FROM w))
     OR EXISTS (SELECT FROM public.automation_logs l LEFT JOIN public.automation_triggers t ON t.id=l.automation_id
       WHERE l.subscriber_id=s AND (l.workspace_id IS DISTINCT FROM w OR t.workspace_id IS DISTINCT FROM w
         OR l.status NOT IN ('success','failed')))
     OR EXISTS (
       SELECT FROM public.campaign_job_recipients r
       LEFT JOIN public.campaign_jobs j ON j.id=r.job_id
       LEFT JOIN public.campaigns c ON c.id=j.campaign_id
       WHERE r.subscriber_id=s AND (r.workspace_id IS DISTINCT FROM w
         OR j.workspace_id IS DISTINCT FROM w OR c.workspace_id IS DISTINCT FROM w
         OR j.completed_at IS NULL OR j.status IS NULL OR j.status NOT IN ('complete','failed')
         OR r.status NOT IN ('sent','failed')
         OR (j.status='failed' AND r.status='sent'))
     )
     OR EXISTS (SELECT FROM public.campaign_events WHERE subscriber_id=s AND workspace_id IS DISTINCT FROM w)
  THEN RETURN 'review'; END IF;
  -- Preserve campaign_job_progress counts without retaining a shared contact key.
  UPDATE public.campaign_job_recipients SET subscriber_id=gen_random_uuid(), error=NULL
    WHERE subscriber_id=s AND workspace_id=w AND status IN ('sent','failed');
  IF EXISTS (SELECT FROM public.campaign_job_recipients WHERE subscriber_id=s)
    THEN RAISE EXCEPTION 'delivery state changed during erasure'; END IF;
  DELETE FROM public.widget_events e USING public.widgets f
    WHERE e.subscriber_id=s AND e.workspace_id=w AND f.id=e.widget_id AND f.workspace_id=w;
  DELETE FROM public.automation_logs l USING public.automation_triggers t
    WHERE l.subscriber_id=s AND l.workspace_id=w AND t.id=l.automation_id AND t.workspace_id=w
      AND l.status IN ('success','failed');
  IF EXISTS (SELECT FROM public.widget_events WHERE subscriber_id=s)
    OR EXISTS (SELECT FROM public.automation_logs WHERE subscriber_id=s)
    THEN RAISE EXCEPTION 'activity changed during erasure'; END IF;
  DELETE FROM public.widget_submissions f USING public.widgets widget
    WHERE f.widget_id=widget.id AND widget.workspace_id=w AND f.workspace_id=w
      AND f.subscriber_id=s AND lower(btrim(f.email))=lower(btrim(contact.email));
  IF EXISTS (SELECT FROM public.widget_submissions WHERE subscriber_id=s)
    THEN RAISE EXCEPTION 'linked submissions remain'; END IF;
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

-- CI-only replacement. Keep the existing function signature and privileges.
CREATE OR REPLACE FUNCTION public.enqueue_campaign_recipients(
  p_job_id     uuid,
  p_workspace  uuid,
  p_audience   text DEFAULT 'confirmed',
  p_list_id    uuid DEFAULT NULL,
  p_country    text DEFAULT NULL,
  p_regions    text[] DEFAULT NULL,
  p_cities     text[] DEFAULT NULL,
  p_center_lat double precision DEFAULT NULL,
  p_center_lng double precision DEFAULT NULL,
  p_radius_km  double precision DEFAULT NULL,
  p_channel    text DEFAULT 'email'
)
RETURNS integer
LANGUAGE sql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
  WITH inserted AS (
    INSERT INTO campaign_job_recipients (job_id, subscriber_id, workspace_id)
    SELECT p_job_id, a.subscriber_id, p_workspace
    FROM public.campaign_audience(
      p_workspace, p_audience, p_list_id, p_country, p_regions, p_cities,
      p_center_lat, p_center_lng, p_radius_km, p_channel
    ) a
    JOIN public.subscribers s ON s.id=a.subscriber_id AND s.workspace_id=p_workspace
    ORDER BY s.id
    FOR KEY SHARE OF s
    ON CONFLICT (job_id, subscriber_id) DO NOTHING
    RETURNING 1
  )
  SELECT COALESCE(count(*), 0)::INTEGER FROM inserted;
$function$;

