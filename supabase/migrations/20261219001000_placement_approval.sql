create schema if not exists placement_private;
revoke all on schema placement_private from public, anon, authenticated;
create table placement_private.approvals (
  form_id uuid primary key references public.widgets(id) on delete cascade,
  workspace_id uuid not null,
  pending jsonb,
  origin text,
  valid_until timestamptz
);
alter table placement_private.approvals enable row level security;
revoke all on placement_private.approvals from public, anon, authenticated;

create function public.placement_action(op text, ws uuid, form_id_arg uuid, actor uuid, payload jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  item placement_private.approvals%rowtype;
begin
  if op='read' then
    select a.* into item from placement_private.approvals a
      join public.widgets w on w.id=a.form_id and w.workspace_id=a.workspace_id
      where a.form_id=form_id_arg and a.workspace_id=ws and a.valid_until>clock_timestamp();
    if not found then return null; end if;
    return jsonb_build_object('enabled',true,'origin',item.origin,'id',form_id_arg);
  end if;
  perform 1 from public.workspace_users where workspace_id=ws and id=actor and is_active and role='owner' for share;
  if not found then return null; end if;
  perform 1 from public.widgets where id=form_id_arg and workspace_id=ws for update;
  if not found then return null; end if;
  if op='revoke' then
    delete from placement_private.approvals where form_id=form_id_arg and workspace_id=ws;
    return 'true'::jsonb;
  end if;
  if op='cancel' then
    update placement_private.approvals set pending=null
      where form_id=form_id_arg and workspace_id=ws
        and pending->>'actor'=actor::text and pending->>'value'=payload->>'value';
    return to_jsonb(found);
  end if;
  if op='current' then
    select * into item from placement_private.approvals where form_id=form_id_arg and workspace_id=ws;
    if item.pending->>'actor'=actor::text then return item.pending; end if;
    return null;
  end if;
  if (payload->>'workspace') is distinct from ws::text or (payload->>'form') is distinct from form_id_arg::text
    or (payload->>'placement') is distinct from form_id_arg::text or (payload->>'actor') is distinct from actor::text
    or coalesce(payload->>'origin','') !~ '^https://[a-z0-9.-]+$'
    or coalesce(payload->>'value','') !~ '^veloce-site=[0-9a-f]{64}$'
    or coalesce((payload->>'expires')::bigint,0)<=extract(epoch from clock_timestamp())*1000 then return null;
  end if;
  if op='issue' then
    insert into placement_private.approvals(form_id,workspace_id,pending) values(form_id_arg,ws,payload)
      on conflict(form_id) do update set pending=excluded.pending
      where placement_private.approvals.workspace_id=ws;
    return to_jsonb(found);
  elsif op='approve' then
    update placement_private.approvals set pending=null,origin=payload->>'origin',valid_until=clock_timestamp()+interval '30 days'
      where form_id=form_id_arg and workspace_id=ws and pending=payload;
    return to_jsonb(found);
  end if;
  return null;
end $$;
revoke all on function public.placement_action(text,uuid,uuid,uuid,jsonb) from public,anon,authenticated;
grant execute on function public.placement_action(text,uuid,uuid,uuid,jsonb) to service_role;
