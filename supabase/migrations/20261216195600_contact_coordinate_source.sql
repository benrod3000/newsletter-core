-- Record provenance only when the server actually writes the coordinate pair.
-- Existing points stay unknown; coordinate changes by legacy paths invalidate it.
ALTER TABLE public.subscribers ADD COLUMN coordinate_source text;
ALTER TABLE public.subscribers ADD CONSTRAINT subscribers_coordinate_source_check
  CHECK (coordinate_source IS NULL OR (
    coordinate_source IN ('ip_estimate', 'browser_reported')
    AND latitude IS NOT NULL AND longitude IS NOT NULL
    AND latitude BETWEEN -90 AND 90 AND longitude BETWEEN -180 AND 180
  ));

CREATE FUNCTION public.guard_subscriber_coordinate_source()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $guard$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF current_user <> 'service_role' THEN
      NEW.coordinate_source := NULL;
    END IF;
  ELSE
    IF NEW.latitude IS DISTINCT FROM OLD.latitude OR NEW.longitude IS DISTINCT FROM OLD.longitude THEN
      IF current_user <> 'service_role' OR NEW.coordinate_source IS NOT DISTINCT FROM OLD.coordinate_source THEN
        NEW.coordinate_source := NULL;
      END IF;
    ELSE
      -- Never relabel an unchanged historical point.
      NEW.coordinate_source := OLD.coordinate_source;
    END IF;
  END IF;
  IF NEW.latitude IS NULL OR NEW.longitude IS NULL THEN
    NEW.coordinate_source := NULL;
  END IF;
  RETURN NEW;
END;
$guard$;
REVOKE ALL ON FUNCTION public.guard_subscriber_coordinate_source() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER subscriber_coordinate_source_guard
BEFORE INSERT OR UPDATE OF latitude, longitude, coordinate_source ON public.subscribers
FOR EACH ROW EXECUTE FUNCTION public.guard_subscriber_coordinate_source();

COMMENT ON COLUMN public.subscribers.coordinate_source IS
  'Source of the stored coordinate pair, not a verified address. NULL means unknown or no coordinates.';
