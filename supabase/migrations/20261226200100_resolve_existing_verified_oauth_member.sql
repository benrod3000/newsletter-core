-- Existing-account-only OAuth lookup. Additive; no changes to the Google or WordPress
-- provisioning routine. Use the same lock and predicate as resolve_verified_oauth_member.
CREATE FUNCTION public.resolve_existing_verified_oauth_member(p_email text)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
DECLARE
  address text := lower(btrim(p_email));
  members jsonb;
BEGIN
  IF address IS NULL OR position('@' in address) < 2 THEN
    RAISE EXCEPTION 'Verified email required';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('oauth-member:' || address, 0));
  SELECT jsonb_agg(m) INTO members FROM (
    SELECT id, workspace_id, email, role, totp_enabled, is_active
    FROM public.workspace_users WHERE lower(btrim(email)) = address LIMIT 2
  ) m;
  RETURN coalesce(members, '[]'::jsonb);
END $$;
REVOKE ALL ON FUNCTION public.resolve_existing_verified_oauth_member(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_existing_verified_oauth_member(text) TO service_role;
NOTIFY pgrst, 'reload schema';
