-- Disposable database only. Runner rolls back the fixture and every mutation.
DO $$
DECLARE
  w uuid := 'f0000000-0000-4000-8000-000000000002';
  s uuid := 'f0000000-0000-4000-8000-000000000003';
  other_ws uuid := gen_random_uuid();
  peer uuid := gen_random_uuid();
  form_id uuid := gen_random_uuid();
  other_form uuid := gen_random_uuid();
  list_key uuid := gen_random_uuid();
  other_campaign uuid := gen_random_uuid();
  actor_id uuid := gen_random_uuid();
  evidence record;
  saved_audit public.gdpr_audit_events%ROWTYPE;
  foreign_audit public.gdpr_audit_events%ROWTYPE;
  failed_key uuid := gen_random_uuid();
  automation_key uuid := gen_random_uuid();
BEGIN
  INSERT INTO public.widgets(id, workspace_id, name, slug) VALUES(form_id,w,'Fixture','ci-retention');
  INSERT INTO public.subscriber_lists(id,workspace_id,name) VALUES(list_key,w,'Fixture');
  INSERT INTO public.subscriber_list_memberships(workspace_id,subscriber_id,list_id) VALUES(w,s,list_key);
  INSERT INTO public.subscriber_notes(workspace_id,subscriber_id,note) VALUES(w,s,'fixture');
  INSERT INTO public.subscriber_tags(workspace_id,subscriber_id,tag) VALUES(w,s,'fixture');
  INSERT INTO public.workspace_users(id,workspace_id,email,password_hash,role,is_active)
    VALUES(actor_id,w,'retention@example.invalid','disabled','owner',false);
  INSERT INTO public.automation_triggers(id,workspace_id,name,trigger_type,created_by,is_active)
    VALUES(automation_key,w,'Fixture','subscriber_joined',actor_id,false),
      (failed_key,w,'Failure','subscriber_joined',actor_id,false);
  INSERT INTO public.automation_logs(automation_id,workspace_id,subscriber_id,trigger_event)
    VALUES(automation_key,w,s,'{"fixture":true}');
  IF public.test_erase_contact(w,s,'fixture') IS DISTINCT FROM 'review'
    THEN RAISE EXCEPTION 'automation history ignored'; END IF;
  UPDATE public.automation_logs SET status='processing' WHERE automation_id=automation_key;
  IF public.test_erase_contact(w,s,'fixture') IS DISTINCT FROM 'review'
    THEN RAISE EXCEPTION 'active work erased'; END IF;
  INSERT INTO public.clients(id,org_id,name,slug)
    SELECT other_ws,org_id,'Second workspace',other_ws::text FROM public.clients WHERE id=w;
  UPDATE public.automation_logs SET status='success',workspace_id=other_ws WHERE automation_id=automation_key;
  IF public.test_erase_contact(w,s,'fixture') IS DISTINCT FROM 'review'
    THEN RAISE EXCEPTION 'foreign automation log ignored'; END IF;
  UPDATE public.automation_logs SET workspace_id=w WHERE automation_id=automation_key;

  INSERT INTO public.widget_events(widget_id,workspace_id,subscriber_id,event_type)
    VALUES(form_id,other_ws,s,'submission');
  IF public.test_erase_contact(w,s,'fixture') IS DISTINCT FROM 'review'
    THEN RAISE EXCEPTION 'form event ignored'; END IF;
  UPDATE public.widget_events SET workspace_id=w WHERE widget_id=form_id;
  INSERT INTO public.subscribers(id,workspace_id,email) VALUES(peer,w,'peer@example.invalid');
  INSERT INTO public.widget_events(widget_id,workspace_id,subscriber_id,event_type)
    VALUES(form_id,w,peer,'submission');
  INSERT INTO public.automation_logs(automation_id,workspace_id,subscriber_id,trigger_event,status)
    VALUES(automation_key,w,peer,'{}','success'),(failed_key,w,s,'{}','failed');

  INSERT INTO public.widget_submissions(widget_id,workspace_id,subscriber_id,email,ip_address,user_agent,referrer,postal_code)
    VALUES(form_id,w,s,'fixture@example.invalid','192.0.2.1','fixture','https://example.invalid','90001');
  IF public.test_erase_contact(w,s,'fixture') IS DISTINCT FROM 'review'
    OR EXISTS (SELECT FROM public.gdpr_audit_events WHERE subscriber_id=s AND action='delete')
    OR NOT EXISTS (SELECT FROM public.campaign_events WHERE subscriber_id=s AND metadata='{"private":true}')
    THEN RAISE EXCEPTION 'review should preserve linked records without claiming erasure'; END IF;

  -- Keep the ordinary removal fixture intact by rolling back the successful path.
  BEGIN
    UPDATE public.widget_submissions SET email='CI-Webhook@example.invalid' WHERE widget_id=form_id;
    INSERT INTO public.widget_submissions(widget_id,workspace_id,subscriber_id,email)
      VALUES(form_id,w,NULL,'ci-webhook@example.invalid');
    IF public.test_erase_contact(w,s,'fixture') IS DISTINCT FROM 'review'
      THEN RAISE EXCEPTION 'detached submission ignored'; END IF;
    -- A detached row's workspace can disagree with its parent. Either link
    -- requires review, but a wholly separate form must remain independent.
    UPDATE public.widget_submissions SET workspace_id=other_ws,email=' CI-WebHook@example.invalid '
      WHERE widget_id=form_id AND subscriber_id IS NULL;
    IF public.test_erase_contact(w,s,'fixture') IS DISTINCT FROM 'review'
      OR NOT EXISTS (SELECT FROM public.widget_submissions WHERE widget_id=form_id
        AND workspace_id=other_ws AND subscriber_id IS NULL AND email=' CI-WebHook@example.invalid ')
      THEN RAISE EXCEPTION 'detached submission with local parent mishandled'; END IF;
    INSERT INTO public.widgets(id,workspace_id,name,slug) VALUES(other_form,other_ws,'Other',other_form::text);
    INSERT INTO public.widget_submissions(widget_id,workspace_id,subscriber_id,email)
      VALUES(other_form,other_ws,NULL,'ci-webhook@example.invalid');
    UPDATE public.widget_submissions SET workspace_id=w,email='other@example.invalid'
      WHERE widget_id=form_id AND subscriber_id IS NULL;
    -- All other ownership checks now pass. Change only the campaign evidence.
    INSERT INTO public.campaigns(id,workspace_id,subject,editor_html,channel)
      VALUES(other_campaign,other_ws,'Other','<p>Fixture</p>','email');
    INSERT INTO public.campaign_events(workspace_id,subscriber_id,campaign_id,email,event_type,metadata)
      VALUES(other_ws,NULL,other_campaign,'ci-webhook@example.invalid','click','{"peer":true}');
    UPDATE public.campaign_events SET email=' CI-WebHook@example.invalid ',subscriber_id=NULL
      WHERE workspace_id=w AND subscriber_id=s;
    IF public.test_erase_contact(w,s,'fixture') IS DISTINCT FROM 'review'
      THEN RAISE EXCEPTION 'detached matching campaign history ignored'; END IF;
    UPDATE public.campaign_events SET workspace_id=other_ws
      WHERE workspace_id=w AND subscriber_id IS NULL AND email=' CI-WebHook@example.invalid ';
    IF public.test_erase_contact(w,s,'fixture') IS DISTINCT FROM 'review'
      OR NOT EXISTS (SELECT FROM public.campaign_events WHERE workspace_id=other_ws
        AND campaign_id='f0000000-0000-4000-8000-000000000004' AND subscriber_id IS NULL
        AND email=' CI-WebHook@example.invalid ' AND metadata='{"private":true}')
      THEN RAISE EXCEPTION 'detached event with local parent mishandled'; END IF;
    UPDATE public.campaign_events SET workspace_id=w
      WHERE workspace_id=other_ws AND campaign_id='f0000000-0000-4000-8000-000000000004'
        AND subscriber_id IS NULL AND email=' CI-WebHook@example.invalid ';
    UPDATE public.campaign_events SET subscriber_id=peer
      WHERE workspace_id=w AND email=' CI-WebHook@example.invalid ';
    IF public.test_erase_contact(w,s,'fixture') IS DISTINCT FROM 'review'
      THEN RAISE EXCEPTION 'matching address on a different contact ignored'; END IF;
    UPDATE public.campaign_events SET subscriber_id=s,email='peer@example.invalid'
      WHERE workspace_id=w AND subscriber_id=peer AND email=' CI-WebHook@example.invalid ';
    IF public.test_erase_contact(w,s,'fixture') IS DISTINCT FROM 'review'
      THEN RAISE EXCEPTION 'conflicting campaign address ignored'; END IF;
    UPDATE public.campaign_events SET email='CI-WebHook@example.invalid',campaign_id=other_campaign
      WHERE workspace_id=w AND subscriber_id=s;
    IF public.test_erase_contact(w,s,'fixture') IS DISTINCT FROM 'review'
      THEN RAISE EXCEPTION 'foreign campaign ignored'; END IF;
    IF EXISTS (SELECT FROM public.gdpr_audit_events WHERE subscriber_id=s AND action='delete')
      OR NOT EXISTS (SELECT FROM public.campaign_events WHERE subscriber_id=s AND metadata='{"private":true}' AND url IS NOT NULL)
      THEN RAISE EXCEPTION 'review modified campaign history or claimed success'; END IF;
    UPDATE public.campaign_events SET campaign_id='f0000000-0000-4000-8000-000000000004'
      WHERE workspace_id=w AND subscriber_id=s;
    -- A separate workspace's export must neither block this request nor change.
    INSERT INTO public.gdpr_audit_events(action,workspace_id,subscriber_id,subscriber_email,admin_username,admin_role)
      VALUES('export',other_ws,NULL,'ci-webhook@example.invalid','fixture','owner')
      RETURNING * INTO foreign_audit;
    FOR evidence IN
      SELECT * FROM (VALUES
        ('linked export without address', w, s, NULL::text),
        ('changed address', w, s, 'old@example.invalid'),
        ('inconsistent workspace', other_ws, s, 'old@example.invalid'),
        ('detached export', w, NULL, ' CI-WebHook@example.invalid '),
        ('different contact', w, peer, 'ci-webhook@example.invalid'),
        ('unknown workspace', NULL, NULL, 'ci-webhook@example.invalid')
      ) AS cases(label,scope_id,contact_id,address)
    LOOP
      BEGIN
        INSERT INTO public.gdpr_audit_events(action,workspace_id,subscriber_id,subscriber_email,admin_username,admin_role,metadata)
          VALUES('export',evidence.scope_id,evidence.contact_id,evidence.address,'fixture','owner','{"fixture":true}')
          RETURNING * INTO saved_audit;
        IF public.test_erase_contact(w,s,'fixture') IS DISTINCT FROM 'review'
          OR NOT EXISTS (SELECT FROM public.gdpr_audit_events a WHERE a.id=saved_audit.id AND a IS NOT DISTINCT FROM saved_audit)
          OR EXISTS (SELECT FROM public.gdpr_audit_events WHERE subscriber_id=s AND action='delete')
          OR NOT EXISTS (SELECT FROM public.subscribers WHERE id=s AND workspace_id=w)
          OR NOT EXISTS (SELECT FROM public.campaign_events WHERE subscriber_id=s AND metadata='{"private":true}')
          THEN RAISE EXCEPTION 'audit review failed for %', evidence.label; END IF;
        RAISE SQLSTATE 'Z0002' USING MESSAGE='roll back just this audit example';
      EXCEPTION WHEN SQLSTATE 'Z0002' THEN NULL;
      END;
    END LOOP;
    BEGIN
      PERFORM public.test_erase_contact(w,s,NULL);
      RAISE EXCEPTION 'expected missing actor failure';
    EXCEPTION WHEN not_null_violation THEN
      IF (SELECT count(*) FROM public.automation_logs WHERE subscriber_id=s) <> 2
        OR NOT EXISTS (SELECT FROM public.widget_events WHERE subscriber_id=s)
        THEN RAISE EXCEPTION 'audit failure lost activity'; END IF;
      IF NOT EXISTS (SELECT FROM public.widget_submissions WHERE widget_id=form_id AND subscriber_id=s AND ip_address IS NOT NULL)
        THEN RAISE EXCEPTION 'audit failure lost submission'; END IF;
    END;
    IF public.test_erase_contact(w,s,'fixture') IS DISTINCT FROM 'deleted'
      THEN RAISE EXCEPTION 'matched submission blocked erasure'; END IF;
    IF NOT EXISTS (SELECT FROM public.widget_submissions WHERE widget_id=other_form
      AND workspace_id=other_ws AND subscriber_id IS NULL AND email='ci-webhook@example.invalid')
      THEN RAISE EXCEPTION 'separate workspace submission changed'; END IF;
    IF EXISTS (SELECT FROM public.automation_logs WHERE automation_id IN (automation_key,failed_key) AND subscriber_id IS DISTINCT FROM peer)
      OR EXISTS (SELECT FROM public.widget_events WHERE widget_id=form_id AND subscriber_id IS DISTINCT FROM peer)
      OR NOT EXISTS (SELECT FROM public.automation_logs WHERE subscriber_id=peer)
      OR NOT EXISTS (SELECT FROM public.widget_events WHERE subscriber_id=peer)
      THEN RAISE EXCEPTION 'wrong activity erased'; END IF;
    IF EXISTS (SELECT FROM public.widget_submissions WHERE widget_id=form_id AND email='CI-Webhook@example.invalid')
      OR NOT EXISTS (SELECT FROM public.widget_submissions WHERE widget_id=form_id AND email='other@example.invalid')
      OR EXISTS (SELECT FROM public.subscribers WHERE id=s)
      OR NOT EXISTS (SELECT FROM public.gdpr_audit_events WHERE subscriber_id=s AND action='delete' AND subscriber_email IS NULL)
      THEN RAISE EXCEPTION 'incorrect linked submission erasure'; END IF;
    IF NOT EXISTS (SELECT FROM public.campaign_events WHERE workspace_id=other_ws AND campaign_id=other_campaign
        AND email='ci-webhook@example.invalid' AND metadata='{"peer":true}')
      THEN RAISE EXCEPTION 'unrelated workspace history changed'; END IF;
    IF NOT EXISTS (SELECT FROM public.gdpr_audit_events a WHERE a.id=foreign_audit.id AND a IS NOT DISTINCT FROM foreign_audit)
      THEN RAISE EXCEPTION 'another workspace audit changed'; END IF;
    RAISE SQLSTATE 'Z0001' USING MESSAGE='restore fixtures';
  EXCEPTION WHEN SQLSTATE 'Z0001' THEN NULL;
  END;

  -- Contrast ordinary removal with the guarded erasure prototype.
  DELETE FROM public.subscribers WHERE workspace_id=w AND id=s AND suppressed=false;
  IF NOT FOUND THEN RAISE EXCEPTION 'fixture contact not removed'; END IF;
  IF EXISTS (SELECT FROM public.subscriber_notes WHERE subscriber_id=s)
    OR EXISTS (SELECT FROM public.subscriber_tags WHERE subscriber_id=s)
    OR EXISTS (SELECT FROM public.subscriber_list_memberships WHERE subscriber_id=s)
    THEN RAISE EXCEPTION 'review dependent record retention'; END IF;
  IF NOT EXISTS (SELECT FROM public.widget_submissions WHERE widget_id=form_id AND subscriber_id IS NULL
        AND email='fixture@example.invalid' AND ip_address IS NOT NULL AND user_agent IS NOT NULL
        AND referrer IS NOT NULL AND postal_code IS NOT NULL)
    OR NOT EXISTS (SELECT FROM public.widget_events WHERE widget_id=form_id AND subscriber_id=s)
    OR NOT EXISTS (SELECT FROM public.automation_logs WHERE automation_id=automation_key AND subscriber_id IS NULL)
    OR NOT EXISTS (SELECT FROM public.campaign_events WHERE workspace_id=w AND subscriber_id IS NULL AND email='ci-webhook@example.invalid')
    THEN RAISE EXCEPTION 'retention behavior changed: review erasure and user-facing notices'; END IF;
END $$;
