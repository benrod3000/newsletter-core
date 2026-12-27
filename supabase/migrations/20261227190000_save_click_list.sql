-- Lists derived from tracking need stricter lifetime rules than ordinary lists.
alter table public.subscriber_lists add column click_derived boolean not null default false;

create function public.prune_click_memberships() returns trigger
language plpgsql security definer set search_path = pg_catalog as $$
begin
  delete from public.subscriber_list_memberships m using public.subscriber_lists l
  where m.subscriber_id=old.id and m.workspace_id=old.workspace_id
    and l.id=m.list_id and l.workspace_id=old.workspace_id and l.click_derived;
  return new;
end $$;
revoke all on function public.prune_click_memberships() from public,anon,authenticated;
create trigger prune_click_memberships after update of consent_analytics_tracking,
  consent_email_marketing,confirmed,suppressed,email on public.subscribers
  for each row when (new.consent_analytics_tracking is not true
    or new.consent_email_marketing is not true or new.confirmed is not true
    or new.suppressed is not false or new.email is distinct from old.email)
  execute function public.prune_click_memberships();

-- The initial membership is written before the list is sealed in the same
-- transaction. Removing a member is allowed. Adding one requires a fresh list.
create function public.guard_click_memberships() returns trigger
language plpgsql security invoker set search_path = pg_catalog as $$
begin
  if exists (select 1 from public.subscriber_lists where id=new.list_id
      and workspace_id=new.workspace_id and click_derived) then
    raise exception 'Create a fresh click review' using errcode='23514';
  end if;
  return new;
end $$;
revoke all on function public.guard_click_memberships() from public,anon,authenticated;
create trigger guard_click_memberships before insert or update of list_id,subscriber_id
  on public.subscriber_list_memberships for each row execute function public.guard_click_memberships();

-- Only the server may submit a reviewed membership set. Recheck the actor,
-- broadcast and current contacts in the same transaction as both inserts.
create function public.save_click_list(p_workspace uuid, p_actor uuid, p_campaign uuid,
  p_list uuid, p_name text, p_members jsonb)
returns integer language plpgsql security invoker set search_path = pg_catalog as $$
declare
  sent_at timestamptz;
  actual jsonb;
  n integer;
begin
  if p_name is null or length(btrim(p_name)) not between 1 and 100
     or jsonb_typeof(p_members) is distinct from 'object' or p_members = '{}'::jsonb then
    raise exception 'Invalid review' using errcode = '22023';
  end if;
  perform 1 from public.workspace_users where id=p_actor and workspace_id=p_workspace
    and is_active and role in ('owner','editor') for share;
  if not found then raise exception 'Membership changed' using errcode='42501'; end if;
  select coalesce(last_sent_at,created_at) into sent_at from public.campaigns
    where id=p_campaign and workspace_id=p_workspace and status='sent' and channel='email' for share;
  if sent_at is null then return 0; end if;

  -- Hold current permissions through commit. Recompute all matches at save,
  -- including new matches absent from the original review.
  with grouped as (
    select subscriber_id, min(lower(btrim(email))) as address
    from public.campaign_events
    where workspace_id=p_workspace and campaign_id=p_campaign and event_type='click'
      and occurred_at>=sent_at and occurred_at<statement_timestamp() and subscriber_id is not null
    group by subscriber_id
    having bool_and(coalesce(btrim(email),'') <> '') and count(distinct lower(btrim(email)))=1
  ), matched as (
    select s.id, g.address from public.subscribers s join grouped g on g.subscriber_id=s.id
    where s.workspace_id=p_workspace and s.confirmed and s.suppressed=false
      and s.consent_email_marketing and s.consent_analytics_tracking
      and lower(btrim(s.email))=g.address
    order by s.id for share of s
  )
  select jsonb_object_agg(id::text,address),count(*) into actual,n from matched;
  if n not between 1 and 5000 or actual is distinct from p_members then return 0; end if;
  insert into public.subscriber_lists(id,workspace_id,name,opt_in_type)
    values(p_list,p_workspace,btrim(p_name),'single');
  insert into public.subscriber_list_memberships(workspace_id,list_id,subscriber_id)
    select p_workspace,p_list,k::uuid from jsonb_object_keys(actual) as keys(k);
  if (select count(*) from public.subscriber_list_memberships where list_id=p_list and workspace_id=p_workspace) <> n
    then raise exception 'Incomplete membership'; end if;
  update public.subscriber_lists set click_derived=true where id=p_list and workspace_id=p_workspace;
  if not found then raise exception 'Could not seal click list'; end if;
  return n;
end $$;
revoke all on function public.save_click_list(uuid,uuid,uuid,uuid,text,jsonb) from public,anon,authenticated;
grant execute on function public.save_click_list(uuid,uuid,uuid,uuid,text,jsonb) to service_role;
