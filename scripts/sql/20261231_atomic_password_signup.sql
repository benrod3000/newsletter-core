-- Apply separately before activating atomic password signup. No data backfill.
begin;
create function public.register_password_owner(
  p_email text, p_name text, p_slug text, p_password_hash text
) returns jsonb language plpgsql security invoker set search_path = pg_catalog as $$
declare
  address text := lower(btrim(p_email));
  org uuid;
  ws uuid;
  member uuid;
begin
  if address is null or address !~ '^[^@[:space:]]+@[^@[:space:]]+[.][^@[:space:]]+$'
     or nullif(btrim(p_name),'') is null or nullif(btrim(p_slug),'') is null
     or nullif(p_password_hash,'') is null or p_password_hash like 'oauth:%' then
    raise exception 'Invalid registration';
  end if;

  -- Match resolve_verified_oauth_member and wordpress_identity_action.
  -- Only self-service provisioning is serialized. Team invitations stay separate.
  perform pg_advisory_xact_lock(hashtextextended('oauth-member:' || address, 0));
  if exists (select from public.workspace_users where lower(btrim(email)) = address) then
    return 'false'::jsonb;
  end if;

  insert into public.organizations(name) values(p_name) returning id into strict org;
  insert into public.clients(name,slug,org_id) values(p_name,p_slug,org) returning id into strict ws;
  insert into public.workspace_users(workspace_id,email,password_hash,role,is_active)
    values(ws,address,p_password_hash,'owner',true) returning id into strict member;
  return jsonb_build_object('id',member,'workspace_id',ws,'email',address);
end;
$$;
revoke all on function public.register_password_owner(text,text,text,text) from public, anon, authenticated;
grant execute on function public.register_password_owner(text,text,text,text) to service_role;
notify pgrst, 'reload schema';
commit;
