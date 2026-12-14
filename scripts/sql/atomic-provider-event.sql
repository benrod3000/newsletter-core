-- Candidate migration source; apply only in disposable CI until promoted.
-- The existing campaign_events primary key acts as the durable receipt,
-- including events without a campaign. No second copy of subscriber PII.
CREATE OR REPLACE FUNCTION public.process_provider_suppression(
  p_event_id uuid, p_workspace_id uuid, p_campaign_id uuid,
  p_subscriber_id uuid, p_email text, p_event_type text,
  p_occurred_at timestamptz
) RETURNS text
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $function$
DECLARE
  s public.subscribers%ROWTYPE;
  inserted_id uuid;
BEGIN
  IF p_event_id IS NULL OR p_workspace_id IS NULL OR p_subscriber_id IS NULL
    OR p_email IS NULL OR p_email = '' OR p_occurred_at IS NULL
    OR p_event_type IS NULL OR p_event_type NOT IN ('bounce','complaint','unsubscribe')
    OR p_occurred_at > now() + interval '5 minutes' THEN
    RETURN 'unattributable';
  END IF;

  IF p_campaign_id IS NOT NULL THEN
    PERFORM 1 FROM public.campaigns
      WHERE id = p_campaign_id AND workspace_id = p_workspace_id AND channel = 'email'
      FOR SHARE;
    IF NOT FOUND THEN RETURN 'unattributable'; END IF;
  END IF;

  SELECT * INTO s FROM public.subscribers
    WHERE id = p_subscriber_id AND workspace_id = p_workspace_id AND email = p_email
    FOR UPDATE;
  IF NOT FOUND THEN RETURN 'unattributable'; END IF;

  INSERT INTO public.campaign_events
    (id, workspace_id, campaign_id, subscriber_id, email, channel, event_type, occurred_at, metadata)
    VALUES (p_event_id, p_workspace_id, p_campaign_id, p_subscriber_id, p_email,
      'email', p_event_type, p_occurred_at, jsonb_build_object('provider', 'sendgrid'))
    ON CONFLICT (id) DO NOTHING RETURNING id INTO inserted_id;
  IF inserted_id IS NULL THEN RETURN 'duplicate'; END IF;

  -- Compare against the current explicit consent epoch and account creation.
  IF p_occurred_at < greatest(s.created_at, coalesce(s.consented_at, s.created_at)) THEN
    RETURN 'stale';
  END IF;

  UPDATE public.subscribers
    SET suppressed = true,
        suppressed_reason = CASE WHEN s.suppressed THEN s.suppressed_reason ELSE p_event_type END,
        suppressed_at = CASE WHEN s.suppressed THEN s.suppressed_at ELSE p_occurred_at END,
        consent_email_marketing = CASE WHEN p_event_type = 'unsubscribe' THEN false ELSE s.consent_email_marketing END
    WHERE id = p_subscriber_id AND workspace_id = p_workspace_id;
  RETURN 'applied';
END;
$function$;
REVOKE ALL ON FUNCTION public.process_provider_suppression(uuid,uuid,uuid,uuid,text,text,timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.process_provider_suppression(uuid,uuid,uuid,uuid,text,text,timestamptz) TO service_role;
