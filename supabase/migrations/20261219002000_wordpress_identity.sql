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
  if op in ('link','unlink','status') then
    select * into m from public.workspace_users where id=(payload->>'member')::uuid
      and workspace_id=(payload->>'tenant')::uuid and is_active
      and role in ('owner','editor','viewer') for update;
    if not found then return case when op='status' then null else 'false'::jsonb end; end if;
    if op='status' then
      return to_jsonb(exists(select from wordpress_private.links where member=m.id and tenant=m.workspace_id));
    end if;
    if op='unlink' then
      delete from wordpress_private.links where member=m.id and tenant=m.workspace_id;
      return to_jsonb(found);
    end if;
    if sub is null or sub !~ '^[1-9][0-9]{0,15}$' or coalesce(addr,'')=''
      or addr is distinct from lower(btrim(m.email)) then return 'false'; end if;
    insert into wordpress_private.links(subject,member,tenant) values(sub,m.id,m.workspace_id)
      on conflict do nothing;
    return to_jsonb(found);
  end if;
  -- Only called by the server after binding the confirmation to the
  -- verified subject, address, browser and client. No automatic linking.
  if op='signup' then
    if d is null or d !~ '^[0-9a-f]{64}
    select u.* into m from wordpress_private.links l join public.workspace_users u
      on u.id=l.member and u.workspace_id=l.tenant where l.subject=sub;
    if found then
      if lower(btrim(m.email)) is distinct from addr then return '"unavailable"'; end if;
      return jsonb_build_object('id',m.id,'workspace_id',m.workspace_id,'role',m.role,
        'is_active',m.is_active,'totp_enabled',m.totp_enabled);
    end if;
    if exists(select from wordpress_private.links where subject=sub) then return '"unavailable"'; end if;
    return to_jsonb(exists(select from public.workspace_users where lower(btrim(email))=addr));
  end if;
  return null;
end;
$$;
revoke all on function public.wordpress_identity_action(text,jsonb) from public, anon, authenticated;
grant execute on function public.wordpress_identity_action(text,jsonb) to service_role;
 or sub is null or sub !~ '^[1-9][0-9]{0,15}
    select u.* into m from wordpress_private.links l join public.workspace_users u
      on u.id=l.member and u.workspace_id=l.tenant where l.subject=sub;
    if found then
      if lower(btrim(m.email)) is distinct from addr then return '"unavailable"'; end if;
      return jsonb_build_object('id',m.id,'workspace_id',m.workspace_id,'role',m.role,
        'is_active',m.is_active,'totp_enabled',m.totp_enabled);
    end if;
    if exists(select from wordpress_private.links where subject=sub) then return '"unavailable"'; end if;
    return to_jsonb(exists(select from public.workspace_users where lower(btrim(email))=addr));
  end if;
  return null;
end;
$$;
revoke all on function public.wordpress_identity_action(text,jsonb) from public, anon, authenticated;
grant execute on function public.wordpress_identity_action(text,jsonb) to service_role;

      or addr is null or length(addr)>254 or addr !~ '^[^@[:space:]]+@[^@[:space:]]+[.][^@[:space:]]+
    select u.* into m from wordpress_private.links l join public.workspace_users u
      on u.id=l.member and u.workspace_id=l.tenant where l.subject=sub;
    if found then
      if lower(btrim(m.email)) is distinct from addr then return '"unavailable"'; end if;
      return jsonb_build_object('id',m.id,'workspace_id',m.workspace_id,'role',m.role,
        'is_active',m.is_active,'totp_enabled',m.totp_enabled);
    end if;
    if exists(select from wordpress_private.links where subject=sub) then return '"unavailable"'; end if;
    return to_jsonb(exists(select from public.workspace_users where lower(btrim(email))=addr));
  end if;
  return null;
end;
$$;
revoke all on function public.wordpress_identity_action(text,jsonb) from public, anon, authenticated;
grant execute on function public.wordpress_identity_action(text,jsonb) to service_role;

      or label is null or length(label) not between 1 and 80 or label ~ '[[:cntrl:]]'
      then return 'false'; end if;
    delete from wordpress_private.attempts where digest=d and expires>clock_timestamp();
    if not found then return 'false'; end if;
    perform pg_advisory_xact_lock(hashtextextended('wp-signup:' || addr,0));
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
        'is_active',m.is_active,'totp_enabled',m.totp_enabled);
    end if;
    if exists(select from wordpress_private.links where subject=sub) then return '"unavailable"'; end if;
    return to_jsonb(exists(select from public.workspace_users where lower(btrim(email))=addr));
  end if;
  return null;
end;
$$;
revoke all on function public.wordpress_identity_action(text,jsonb) from public, anon, authenticated;
grant execute on function public.wordpress_identity_action(text,jsonb) to service_role;
