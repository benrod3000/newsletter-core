-- Apply before deploying the source-aware submit handler.
ALTER TABLE public.widget_events ADD COLUMN link_source text
  CHECK (link_source IS NULL OR (event_type='submission' AND link_source IN ('instagram-bio','instagram-story','facebook','youtube','website','email','qr')));

ALTER TABLE public.widget_events ADD COLUMN created_contact boolean
  CHECK (created_contact IS NULL OR event_type='submission');

CREATE FUNCTION public.form_link_counts(p_workspace uuid, p_start timestamptz, p_end timestamptz)
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog AS $$
  SELECT coalesce(jsonb_object_agg(widget_id, counts), '{}'::jsonb)
  FROM (
    SELECT widget_id, jsonb_object_agg(label, jsonb_build_object('total', n, 'new', created, 'existing', matched, 'unknown', n-created-matched)) AS counts
    FROM (
      SELECT widget_id, coalesce(link_source, 'untagged') AS label, count(*) AS n,
        count(*) FILTER (WHERE created_contact IS TRUE) AS created,
        count(*) FILTER (WHERE created_contact IS FALSE) AS matched
      FROM public.widget_events
      WHERE workspace_id=p_workspace AND event_type='submission'
        AND (p_start IS NULL OR occurred_at >= p_start) AND occurred_at < p_end
      GROUP BY widget_id, coalesce(link_source, 'untagged')
    ) totals GROUP BY widget_id
  ) by_form;
$$;
REVOKE ALL ON FUNCTION public.form_link_counts(uuid,timestamptz,timestamptz) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.form_link_counts(uuid,timestamptz,timestamptz) TO authenticated, service_role;
