-- Preserve the network estimate independently of user-shared device coordinates.
-- NULL provenance identifies legacy submissions. Do not infer historical sources.
ALTER TABLE public.widget_submissions
  ADD COLUMN IF NOT EXISTS ip_context jsonb,
  ADD COLUMN IF NOT EXISTS location_source text,
  ADD CONSTRAINT widget_submissions_ip_context_object
    CHECK (ip_context IS NULL OR jsonb_typeof(ip_context) = 'object'),
  ADD CONSTRAINT widget_submissions_location_source_allowed
    CHECK (location_source IS NULL OR location_source IN ('ip_estimate', 'browser_reported', 'unavailable', 'disabled'));

COMMENT ON COLUMN public.widget_submissions.ip_context IS
  'Validated approximate network geography from hosting edge headers, not a verified residence. Null when disabled or unavailable.';
COMMENT ON COLUMN public.widget_submissions.location_source IS
  'Source of submission location, independent of contact location. Null indicates a legacy record with unknown provenance.';
