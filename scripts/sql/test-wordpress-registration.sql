-- Disposable schema fixture only. Never apply to a linked project.
begin;
create schema wordpress_private;
revoke all on schema wordpress_private from public, anon, authenticated;
create table wordpress_private.attempts (
  digest text primary key,
  expires timestamptz not null default (now()+interval '10 minutes')
);
create index on wordpress_private.attempts(expires);
create table wordpress_private.links (
  subject text primary key,
  member uuid unique not null references public.workspace_users(id) on delete cascade,
  tenant uuid not null,
  linked_at timestamptz not null default now()
);
create table wordpress_private.signup_handoffs (
  digest text primary key,
  subject text not null references wordpress_private.links(subject) on delete cascade,
  member uuid not null,
  tenant uuid not null,
  email_hash bytea not null,
  expires timestamptz not null default (clock_timestamp()+interval '60 seconds')
);
alter table wordpress_private.signup_handoffs enable row level security;
alter table wordpress_private.links enable row level security;
alter table wordpress_private.attempts enable row level security;
revoke all on all tables in schema wordpress_private from public, anon, authenticated;

-- Only the server handles identity responses and authenticated membership IDs.
create function public.wordpress_identity_action(op text, payload jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  d text := payload->>'digest';
  sub text := payload->>'subject';
  addr text := lower(btrim(payload->>'email'));
  m public.workspace_users%rowtype;
  organization uuid;
  workspace uuid;
  handoff wordpress_private.signup_handoffs%rowtype;
  label text := btrim(payload->>'name');
begin
  if op in ('begin','consume') then
    if d is null or d !~ '^[0-9a-f]{64}$' then return 'false'; end if;
    if op='begin' then
      delete from wordpress_private.attempts where expires<=clock_timestamp();
      insert into wordpress_private.attempts(digest) values(d) on conflict do nothing;
    else
      delete from wordpress_private.attempts where digest=d and expires>clock_timestamp();
    end if;
    return to_jsonb(found);
  end if;
  -- Only called by the server after binding the confirmation to the
  -- verified subject, address, browser and client. No automatic linking.
  if op='redeem_signup' then
    delete from wordpress_private.signup_handoffs where digest=d returning * into handoff;
    if not found or handoff.expires<=clock_timestamp() then return 'false'; end if;
    select u.* into m from wordpress_private.links l join public.workspace_users u
      on u.id=l.member and u.workspace_id=l.tenant
      where l.subject=handoff.subject and l.member=handoff.member and l.tenant=handoff.tenant
        and sha256(convert_to(lower(btrim(u.email)),'UTF8'))=handoff.email_hash and u.is_active;
    if not found then return 'false'; end if;
    return jsonb_build_object('id',m.id,'workspace_id',m.workspace_id,'role',m.role,
      'email',m.email,'is_active',m.is_active,'totp_enabled',m.totp_enabled);
  end if;
  -- Returning members use the same one-time exchange. Bind the original
  -- membership and check it again at redemption, including current MFA.
  if op='prepare_login' then
    if coalesce(payload->>'handoff','') !~ '^[0-9a-f]{64}
    if coalesce(payload->>'handoff','') !~ '^[0-9a-f]{64}$'
      then return 'false'; end if;
    if d is null or d !~ '^[0-9a-f]{64}$' or sub is null or sub !~ '^[1-9][0-9]{0,15}$'
      or addr is null or length(addr)>254 or addr !~ '^[^@[:space:]]+@[^@[:space:]]+[.][^@[:space:]]+$'
      or label is null or length(label) not between 1 and 80 or label ~ '[[:cntrl:]]'
      then return 'false'; end if;
    delete from wordpress_private.attempts where digest=d and expires>clock_timestamp();
    if not found then return 'false'; end if;
    perform pg_advisory_xact_lock(hashtextextended('oauth-member:' || addr,0));
    if exists(select from public.workspace_users where lower(btrim(email))=addr)
       or exists(select from wordpress_private.links where subject=sub)
       then return 'false'; end if;
    begin
      insert into public.organizations(name) values(label) returning id into organization;
      insert into public.clients(name,slug,org_id) values(label,'wp-' || gen_random_uuid()::text,organization)
        returning id into workspace;
      insert into public.workspace_users(workspace_id,email,password_hash,role,is_active)
        values(workspace,addr,'oauth:' || gen_random_uuid()::text,'owner',true) returning * into m;
      insert into wordpress_private.links(subject,member,tenant) values(sub,m.id,workspace);
        delete from wordpress_private.signup_handoffs where expires<=clock_timestamp();
        insert into wordpress_private.signup_handoffs(digest,subject,member,tenant,email_hash)
          values(payload->>'handoff',sub,m.id,workspace,sha256(convert_to(addr,'UTF8')));
    exception when unique_violation then return 'false';
    end;
    return 'true';
  end if;
  if op='lookup' then
    select u.* into m from wordpress_private.links l join public.workspace_users u
      on u.id=l.member and u.workspace_id=l.tenant where l.subject=sub;
    if found then
      if lower(btrim(m.email)) is distinct from addr then return '"unavailable"'; end if;
      return jsonb_build_object('id',m.id,'workspace_id',m.workspace_id,'role',m.role,
        'email',m.email,'is_active',m.is_active,'totp_enabled',m.totp_enabled);
    end if;
    if exists(select from wordpress_private.links where subject=sub) then return '"unavailable"'; end if;
    return to_jsonb(exists(select from public.workspace_users where lower(btrim(email))=addr));
  end if;
  return null;
end;
$$;
revoke all on function public.wordpress_identity_action(text,jsonb) from public, anon, authenticated;
grant execute on function public.wordpress_identity_action(text,jsonb) to service_role;

do $$
begin
  if has_function_privilege('anon','public.wordpress_identity_action(text,jsonb)','execute')
    or has_function_privilege('authenticated','public.wordpress_identity_action(text,jsonb)','execute') then
    raise exception 'WordPress identity operations must remain server-only';
  end if;
end;
$$;
notify pgrst, 'reload schema';
commit;

      then return 'false'; end if;
    delete from wordpress_private.signup_handoffs where expires<=clock_timestamp();
    insert into wordpress_private.signup_handoffs(digest,subject,member,tenant,email_hash)
      select payload->>'handoff',l.subject,l.member,l.tenant,sha256(convert_to(addr,'UTF8'))
      from wordpress_private.links l join public.workspace_users u
        on u.id=l.member and u.workspace_id=l.tenant
      where l.subject=sub and l.member::text=payload->>'member'
        and l.tenant::text=payload->>'tenant' and lower(btrim(u.email))=addr and u.is_active
      on conflict do nothing;
    return to_jsonb(found);
  end if;
  if op='signup' then
    if coalesce(payload->>'handoff','') !~ '^[0-9a-f]{64}$'
      then return 'false'; end if;
    if d is null or d !~ '^[0-9a-f]{64}$' or sub is null or sub !~ '^[1-9][0-9]{0,15}$'
      or addr is null or length(addr)>254 or addr !~ '^[^@[:space:]]+@[^@[:space:]]+[.][^@[:space:]]+$'
      or label is null or length(label) not between 1 and 80 or label ~ '[[:cntrl:]]'
      then return 'false'; end if;
    delete from wordpress_private.attempts where digest=d and expires>clock_timestamp();
    if not found then return 'false'; end if;
    perform pg_advisory_xact_lock(hashtextextended('oauth-member:' || addr,0));
    if exists(select from public.workspace_users where lower(btrim(email))=addr)
       or exists(select from wordpress_private.links where subject=sub)
       then return 'false'; end if;
    begin
      insert into public.organizations(name) values(label) returning id into organization;
      insert into public.clients(name,slug,org_id) values(label,'wp-' || gen_random_uuid()::text,organization)
        returning id into workspace;
      insert into public.workspace_users(workspace_id,email,password_hash,role,is_active)
        values(workspace,addr,'oauth:' || gen_random_uuid()::text,'owner',true) returning * into m;
      insert into wordpress_private.links(subject,member,tenant) values(sub,m.id,workspace);
        delete from wordpress_private.signup_handoffs where expires<=clock_timestamp();
        insert into wordpress_private.signup_handoffs(digest,subject,member,tenant,email_hash)
          values(payload->>'handoff',sub,m.id,workspace,sha256(convert_to(addr,'UTF8')));
    exception when unique_violation then return 'false';
    end;
    return 'true';
  end if;
  if op='lookup' then
    select u.* into m from wordpress_private.links l join public.workspace_users u
      on u.id=l.member and u.workspace_id=l.tenant where l.subject=sub;
    if found then
      if lower(btrim(m.email)) is distinct from addr then return '"unavailable"'; end if;
      return jsonb_build_object('id',m.id,'workspace_id',m.workspace_id,'role',m.role,
        'email',m.email,'is_active',m.is_active,'totp_enabled',m.totp_enabled);
    end if;
    if exists(select from wordpress_private.links where subject=sub) then return '"unavailable"'; end if;
    return to_jsonb(exists(select from public.workspace_users where lower(btrim(email))=addr));
  end if;
  return null;
end;
$$;
revoke all on function public.wordpress_identity_action(text,jsonb) from public, anon, authenticated;
grant execute on function public.wordpress_identity_action(text,jsonb) to service_role;

do $$
begin
  if has_function_privilege('anon','public.wordpress_identity_action(text,jsonb)','execute')
    or has_function_privilege('authenticated','public.wordpress_identity_action(text,jsonb)','execute') then
    raise exception 'WordPress identity operations must remain server-only';
  end if;
end;
$$;
notify pgrst, 'reload schema';
commit;
