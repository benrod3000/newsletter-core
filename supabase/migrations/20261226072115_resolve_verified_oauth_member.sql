-- Only the trusted OAuth callback can provision a verified identity.
CREATE FUNCTION public.resolve_verified_oauth_member(p_email text, p_name text)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
DECLARE
  address text := lower(btrim(p_email));
  title text := left(coalesce(nullif(btrim(p_name), ''), 'New'), 80) || '''s Workspace';
  org uuid;
  ws uuid;
  members jsonb;
BEGIN
  IF address IS NULL OR position('@' in address) < 2 THEN
    RAISE EXCEPTION 'Verified email required';
  END IF;
  -- Serialize first callbacks for the same address, even across providers.
  PERFORM pg_advisory_xact_lock(hashtextextended('oauth-member:' || address, 0));
  SELECT jsonb_agg(m) INTO members FROM (
    SELECT id, workspace_id, email, role, totp_enabled, is_active
    FROM public.workspace_users WHERE lower(btrim(email)) = address LIMIT 2
  ) m;
  IF members IS NOT NULL THEN RETURN members; END IF;

  INSERT INTO public.organizations(name) VALUES (title) RETURNING id INTO STRICT org;
  INSERT INTO public.clients(org_id,name,slug)
    VALUES (org,title,'workspace-' || gen_random_uuid()::text) RETURNING id INTO STRICT ws;
  INSERT INTO public.workspace_users(workspace_id,email,password_hash,role,is_active)
    VALUES (ws,address,'oauth:' || gen_random_uuid()::text,'owner',true)
    RETURNING jsonb_build_array(jsonb_build_object('id',id,'workspace_id',workspace_id,
      'email',email,'role',role,'totp_enabled',totp_enabled,'is_active',is_active)) INTO STRICT members;
  RETURN members;
END $$;
REVOKE ALL ON FUNCTION public.resolve_verified_oauth_member(text,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_verified_oauth_member(text,text) TO service_role;
NOTIFY pgrst, 'reload schema';
