-- Apply before deploying the source-aware submit handler.
ALTER TABLE public.widget_events ADD COLUMN link_source text
  CHECK (link_source IS NULL OR (event_type='submission' AND link_source IN ('instagram-bio','instagram-story','facebook','youtube','website','email','qr')));

ALTER TABLE public.widget_events ADD COLUMN created_contact boolean
  CHECK (created_contact IS NULL OR event_type='submission');

CREATE FUNCTION public.form_link_counts(p_workspace uuid, p_start timestamptz, p_end timestamptz)
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog AS $$
  WITH events AS (
    SELECT widget_id, coalesce(link_source,'untagged') AS label, created_contact, subscriber_id
    FROM public.widget_events
    WHERE workspace_id=p_workspace AND event_type='submission'
      AND (p_start IS NULL OR occurred_at >= p_start) AND occurred_at < p_end
  ), totals AS (
    SELECT widget_id,label,count(*) AS n,
      count(*) FILTER (WHERE created_contact IS TRUE) AS created,
      count(*) FILTER (WHERE created_contact IS FALSE) AS matched
    FROM events GROUP BY widget_id,label
  ), groups_by_city AS (
    SELECT e.widget_id,e.label,btrim(s.city) AS city,nullif(btrim(s.region),'') AS region,
      nullif(btrim(s.country),'') AS country,count(DISTINCT s.id) AS contacts
    FROM events e JOIN public.subscribers s ON s.id=e.subscriber_id AND s.workspace_id=p_workspace
    WHERE e.created_contact IS TRUE AND nullif(btrim(s.city),'') IS NOT NULL
    GROUP BY 1,2,3,4,5 HAVING count(DISTINCT s.id)>=5
  ), ranked AS (
    SELECT *,row_number() OVER (PARTITION BY widget_id,label ORDER BY contacts DESC,city,region,country) AS position
    FROM groups_by_city
  ), cities AS (
    SELECT widget_id,label,jsonb_agg(jsonb_build_object('name',concat_ws(', ',city,region,country),
      'count',contacts) ORDER BY position) AS top_cities
    FROM ranked WHERE position<=3 GROUP BY widget_id,label
  ), by_form AS (
    SELECT widget_id,jsonb_object_agg(label,jsonb_build_object('total',n,'new',created,
      'existing',matched,'unknown',n-created-matched,'cities',coalesce(top_cities,'[]'::jsonb))) AS counts
    FROM totals LEFT JOIN cities USING(widget_id,label) GROUP BY widget_id
  )
  SELECT coalesce(jsonb_object_agg(widget_id,counts),'{}'::jsonb) FROM by_form;
$$;
REVOKE ALL ON FUNCTION public.form_link_counts(uuid,timestamptz,timestamptz) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.form_link_counts(uuid,timestamptz,timestamptz) TO authenticated, service_role;
