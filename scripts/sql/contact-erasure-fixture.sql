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

-- Test database only. Never generate a replacement at runtime.
CREATE SCHEMA ci_optout;
REVOKE ALL ON SCHEMA ci_optout FROM PUBLIC, anon, authenticated;
GRANT USAGE ON SCHEMA ci_optout TO service_role;
CREATE TABLE ci_optout.versions (
  generation integer PRIMARY KEY, vault_id uuid NOT NULL UNIQUE, checksum bytea NOT NULL UNIQUE
);
CREATE FUNCTION ci_optout.rotate_for_test(g integer) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE material bytea := extensions.gen_random_bytes(32);
BEGIN
  INSERT INTO ci_optout.versions VALUES
    (g, vault.create_secret(encode(material,'hex')), extensions.digest(material,'sha256'));
END $$;
REVOKE ALL ON FUNCTION ci_optout.rotate_for_test(integer) FROM PUBLIC,anon,authenticated,service_role;
-- A missing registry row silently defeats lookup even if its Vault secret exists.
CREATE FUNCTION ci_optout.keep_versions() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  RAISE EXCEPTION 'Opt-out key history is append-only' USING ERRCODE='Z0098';
END $$;
REVOKE ALL ON FUNCTION ci_optout.keep_versions() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER keep_history BEFORE DELETE OR UPDATE OR TRUNCATE ON ci_optout.versions
  FOR EACH STATEMENT EXECUTE FUNCTION ci_optout.keep_versions();
SELECT ci_optout.rotate_for_test(1);

CREATE FUNCTION ci_optout.tags(w uuid,address text) RETURNS bytea[]
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE item record; k bytea; results bytea[] := '{}';
BEGIN
  FOR item IN SELECT v.checksum,d.decrypted_secret FROM ci_optout.versions v
    LEFT JOIN vault.decrypted_secrets d ON d.id=v.vault_id ORDER BY v.generation DESC
  LOOP
    IF item.decrypted_secret IS NULL OR item.decrypted_secret !~ '^[0-9a-f]{64}$' THEN
      RAISE EXCEPTION 'Opt-out key unavailable' USING ERRCODE='Z0097';
    END IF;
    k := decode(item.decrypted_secret,'hex');
    IF extensions.digest(k,'sha256') IS DISTINCT FROM item.checksum THEN
      RAISE EXCEPTION 'Unexpected opt-out key' USING ERRCODE='Z0097';
    END IF;
    results := array_append(results,extensions.hmac(convert_to(w::text || ':' || lower(btrim(address)), 'UTF8'),k,'sha256'));
  END LOOP;
  IF cardinality(results)=0 THEN RAISE EXCEPTION 'No opt-out keys' USING ERRCODE='Z0097'; END IF;
  RETURN results;
END $$;
REVOKE ALL ON FUNCTION ci_optout.tags(uuid,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION ci_optout.tags(uuid,text) TO service_role;
CREATE TABLE ci_optout.blocks (workspace_id uuid NOT NULL, fingerprint bytea NOT NULL,
  PRIMARY KEY(workspace_id,fingerprint));
GRANT INSERT, SELECT ON ci_optout.blocks TO service_role;

CREATE FUNCTION ci_optout.tag(w uuid, address text) RETURNS bytea
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  RETURN (ci_optout.tags(w,address))[1];
END $$;
REVOKE ALL ON FUNCTION ci_optout.tag(uuid,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION ci_optout.tag(uuid,text) TO service_role;

-- AFTER the unique index wait so an import racing a deletion sees the committed marker.
CREATE FUNCTION ci_optout.protect() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE candidates bytea[];
BEGIN
  IF NEW.email IS NULL THEN RETURN NEW; END IF;
  candidates := ci_optout.tags(NEW.workspace_id,NEW.email);
  IF EXISTS (SELECT FROM ci_optout.blocks b
    WHERE b.workspace_id=NEW.workspace_id AND b.fingerprint=ANY(candidates))
  THEN RAISE EXCEPTION 'previous unsubscribe' USING ERRCODE='Z0095'; END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ci_optout.protect() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER ci_check_optout AFTER INSERT OR UPDATE OF email,workspace_id,consent_email_marketing,suppressed
  ON public.subscribers FOR EACH ROW EXECUTE FUNCTION ci_optout.protect();

CREATE FUNCTION ci_optout.try_import(w uuid,address text) RETURNS text
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  INSERT INTO public.subscribers(workspace_id,email,confirmed,consent_email_marketing,suppressed)
    VALUES(w,address,true,true,false) ON CONFLICT(workspace_id,email) DO NOTHING;
  RETURN CASE WHEN FOUND THEN 'inserted' ELSE 'existing' END;
EXCEPTION WHEN SQLSTATE 'Z0095' THEN RETURN 'blocked';
END $$;
REVOKE ALL ON FUNCTION ci_optout.try_import(uuid,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION ci_optout.try_import(uuid,text) TO service_role;

CREATE FUNCTION public.test_erase_contact(w uuid,s uuid,actor text)
RETURNS text LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
DECLARE contact public.subscribers%ROWTYPE;
  opted_out boolean;
BEGIN
  SELECT * INTO contact FROM public.subscribers WHERE workspace_id=w AND id=s FOR UPDATE;
  IF NOT FOUND THEN RETURN 'missing'; END IF;
  -- Freeze the job and recipient together while checking the final outcome.
  PERFORM 1 FROM public.campaign_job_recipients r JOIN public.campaign_jobs j ON j.id=r.job_id
    WHERE r.subscriber_id=s ORDER BY j.id FOR UPDATE OF j,r;
  opted_out := contact.suppressed IS TRUE AND contact.consent_email_marketing IS FALSE
    AND contact.suppressed_reason IS NOT DISTINCT FROM 'unsubscribe';
  IF (NOT opted_out AND (contact.suppressed IS NOT FALSE OR contact.consent_email_marketing IS NOT TRUE))
     OR contact.email IS NULL OR btrim(contact.email)=''
     OR EXISTS (
       SELECT FROM public.widget_submissions f
       LEFT JOIN public.widgets widget ON widget.id=f.widget_id
       WHERE (f.subscriber_id=s AND (f.workspace_id IS DISTINCT FROM w
         OR widget.workspace_id IS DISTINCT FROM w
         OR lower(btrim(f.email)) IS DISTINCT FROM lower(btrim(contact.email))))
       OR ((f.workspace_id=w OR widget.workspace_id=w) AND lower(btrim(f.email))=lower(btrim(contact.email))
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
     -- Preserve historical evidence until retention and prior copies are reviewed.
     -- A direct link matters even if the address changed or was omitted.
     OR EXISTS (
       SELECT FROM public.gdpr_audit_events a
       WHERE a.subscriber_id=s
          OR ((a.workspace_id=w OR a.workspace_id IS NULL)
              AND lower(btrim(a.subscriber_email))=lower(btrim(contact.email)))
     )
     -- An email match alone does not establish ownership of event history.
     OR EXISTS (
       SELECT FROM public.campaign_events e
       LEFT JOIN public.campaigns c ON c.id=e.campaign_id
       WHERE (e.subscriber_id=s AND (e.workspace_id IS DISTINCT FROM w
         OR (e.campaign_id IS NOT NULL AND c.workspace_id IS DISTINCT FROM w)
         OR lower(btrim(e.email)) IS DISTINCT FROM lower(btrim(contact.email))))
       OR ((e.workspace_id=w OR c.workspace_id=w) AND lower(btrim(e.email))=lower(btrim(contact.email))
         AND e.subscriber_id IS DISTINCT FROM s)
     )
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
    WHERE workspace_id=w AND subscriber_id=s
      AND lower(btrim(email))=lower(btrim(contact.email));
  IF EXISTS (SELECT FROM public.campaign_events e
       WHERE (e.subscriber_id=s AND (e.workspace_id IS DISTINCT FROM w
               OR e.email IS DISTINCT FROM 'deleted@redacted.local' OR e.url IS NOT NULL
               OR e.metadata::jsonb IS DISTINCT FROM '{"gdpr_erased":true}'::jsonb))
          OR (e.workspace_id=w AND e.subscriber_id IS DISTINCT FROM s
              AND lower(btrim(e.email))=lower(btrim(contact.email)))) THEN
    RAISE EXCEPTION 'campaign history changed during erasure';
  END IF;
  IF opted_out THEN
    INSERT INTO ci_optout.blocks VALUES(w,ci_optout.tag(w,contact.email));
  END IF;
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
