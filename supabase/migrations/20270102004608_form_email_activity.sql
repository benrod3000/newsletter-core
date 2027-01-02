-- No backfill. A historical submission is not evidence of a send, an open or consent.
SET LOCAL lock_timeout = '4s';
ALTER TABLE public.widget_submissions
  ADD COLUMN email_status text CHECK (email_status IN ('not_requested','not_sent','unconfirmed','accepted')),
  ADD COLUMN email_status_at timestamptz,
  ADD COLUMN email_measurement text CHECK (email_measurement IN ('off','download_v1','contact_v1','withdrawn')),
  ADD COLUMN email_first_open_at timestamptz,
  ADD COLUMN email_first_click_at timestamptz;

-- A form receipt is scoped to one request. Never promote a file request to a
-- subscriber preference. The service verifies the signed URL before this call.
CREATE FUNCTION public.record_form_email_signal(p_submission uuid, p_subscriber uuid, p_kind text)
RETURNS text LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  contact public.subscribers%ROWTYPE;
  mode text;
BEGIN
  IF p_kind IS NULL OR p_kind NOT IN ('open','click') THEN RETURN NULL; END IF;
  SELECT * INTO contact FROM public.subscribers WHERE id=p_subscriber AND suppressed IS FALSE FOR SHARE;
  IF NOT FOUND THEN RETURN NULL; END IF;

  SELECT f.email_measurement INTO mode FROM public.widget_submissions f
    JOIN public.widgets w ON w.id=f.widget_id AND w.workspace_id=f.workspace_id
    WHERE f.id=p_submission AND f.subscriber_id=contact.id
      AND f.workspace_id=contact.workspace_id AND f.email=contact.email
      AND f.email_status IN ('accepted','unconfirmed')
      AND (f.email_measurement='download_v1' OR
           (f.email_measurement='contact_v1' AND contact.consent_analytics_tracking IS TRUE))
    FOR UPDATE OF f;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF p_kind='open' THEN
    UPDATE public.widget_submissions SET email_first_open_at=clock_timestamp()
      WHERE id=p_submission AND email_first_open_at IS NULL;
  ELSE
    UPDATE public.widget_submissions SET email_first_click_at=clock_timestamp()
      WHERE id=p_submission AND email_first_click_at IS NULL;
  END IF;
  RETURN mode;
END $$;
REVOKE ALL ON FUNCTION public.record_form_email_signal(uuid,uuid,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.record_form_email_signal(uuid,uuid,text) TO service_role;

-- Serialize with the first-signal write. A tracking-only withdrawal also stops
-- previously issued download links without changing marketing permission.
CREATE FUNCTION public.withdraw_email_tracking(p_token uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  sub uuid;
  ws uuid;
BEGIN
  UPDATE public.subscribers SET consent_analytics_tracking=false
    WHERE unsubscribe_token=p_token RETURNING id,workspace_id INTO sub,ws;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE public.widget_submissions SET email_measurement='withdrawn'
    WHERE subscriber_id=sub AND workspace_id=ws AND email_measurement IN ('download_v1','contact_v1');
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.withdraw_email_tracking(uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.withdraw_email_tracking(uuid) TO service_role;

DO $check$
BEGIN
  IF has_column_privilege('authenticated','public.widget_submissions','email_measurement','SELECT')
     OR has_column_privilege('anon','public.widget_submissions','email_first_open_at','SELECT')
     OR NOT has_table_privilege('service_role','public.widget_submissions','UPDATE')
  THEN RAISE EXCEPTION 'Unexpected form email grants'; END IF;
END $check$;
