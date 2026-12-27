begin;
-- Synthetic records, only in disposable local Supabase. No provider calls.
INSERT INTO public.organizations (id,name)
VALUES ('f0000000-0000-4000-8000-000000000001','CI webhook fixture');
INSERT INTO public.clients (id,org_id,name,slug)
VALUES ('f0000000-0000-4000-8000-000000000002','f0000000-0000-4000-8000-000000000001','CI webhook fixture','ci-webhook-fixture');
INSERT INTO public.subscribers (id,workspace_id,email,created_at,consented_at,consent_email_marketing,confirmed,suppressed)
VALUES ('f0000000-0000-4000-8000-000000000003','f0000000-0000-4000-8000-000000000002','ci-webhook@example.invalid',now()-interval '10 days',now()-interval '2 days',true,true,false);
INSERT INTO public.campaigns (id,workspace_id,subject,editor_html,channel)
VALUES ('f0000000-0000-4000-8000-000000000004','f0000000-0000-4000-8000-000000000002','CI webhook fixture','<p>Fixture</p>','email');

-- Disposable CI database only.
INSERT INTO public.campaign_events(workspace_id,subscriber_id,campaign_id,email,event_type,url,metadata)
SELECT workspace_id,id,'f0000000-0000-4000-8000-000000000004',email,'click','https://example.invalid/private','{"private":true}'
FROM public.subscribers WHERE id='f0000000-0000-4000-8000-000000000003';


create function pg_temp.reject_fixture_membership() returns trigger language plpgsql as $$
begin
 if current_setting('ci.fail_member',true) = 'yes' then
   raise exception 'Simulated write failure' using errcode='ZX001';
 end if;
 return new;
end $$;
create trigger fail_fixture before insert on public.subscriber_list_memberships
 for each row execute function pg_temp.reject_fixture_membership();

do $$
declare
 w uuid := 'f0000000-0000-4000-8000-000000000002';
 s uuid := 'f0000000-0000-4000-8000-000000000003';
 c uuid := 'f0000000-0000-4000-8000-000000000004';
 a uuid := gen_random_uuid(); l uuid := gen_random_uuid(); t uuid := gen_random_uuid();
 members jsonb := jsonb_build_object(s::text,'ci-webhook@example.invalid');
begin
 if has_function_privilege('authenticated','public.save_click_list(uuid,uuid,uuid,uuid,text,jsonb)','execute')
 or has_function_privilege('anon','public.save_click_list(uuid,uuid,uuid,uuid,text,jsonb)','execute')
 then raise exception 'Unexpected RPC grant'; end if;
 insert into public.workspace_users(id,workspace_id,email,password_hash,role,is_active)
 values(a,w,'actor@example.invalid','disabled','viewer',true);
 update public.campaigns set status='sent',last_sent_at=now()-interval '1 day' where id=c;
 update public.subscribers set consent_analytics_tracking=true where id=s;
 begin
   perform public.save_click_list(w,a,c,l,'Test',members);
   raise exception 'Viewer accepted';
 exception when insufficient_privilege then null; end;
 update public.workspace_users set role='editor' where id=a;
 if public.save_click_list(w,a,c,l,'Test',jsonb_build_object(t::text,'ci-webhook@example.invalid')) <> 0
 then raise exception 'Same-count swap accepted'; end if;
 update public.subscribers set suppressed=true where id=s;
 if public.save_click_list(w,a,c,l,'Test',members) <> 0 then raise exception 'Opt-out accepted'; end if;
 update public.subscribers set suppressed=false, consent_analytics_tracking=false where id=s;
 if public.save_click_list(w,a,c,l,'Test',members) <> 0 then raise exception 'Tracking withdrawal accepted'; end if;
 if exists(select from public.subscriber_lists where id=l) then raise exception 'Partial list'; end if;
 update public.subscribers set consent_analytics_tracking=true where id=s;
 perform set_config('ci.fail_member','yes',true);
 begin
   perform public.save_click_list(w,a,c,l,'Test',members);
   raise exception 'Missing simulated failure';
 exception when sqlstate 'ZX001' then null; end;
 perform set_config('ci.fail_member','no',true);
 if exists(select from public.subscriber_lists where id=l) then raise exception 'List survived failed membership'; end if;
 if public.save_click_list(w,a,c,l,'Test',members) <> 1 then raise exception 'Valid save failed'; end if;
 begin
   perform public.save_click_list(w,a,c,l,'Second',members);
   raise exception 'Replay accepted';
 exception when unique_violation then null; end;
 if (select count(*) from public.subscriber_list_memberships where list_id=l and subscriber_id=s) <> 1
 then raise exception 'Wrong membership'; end if;
 insert into public.subscriber_lists(id,workspace_id,name) values(t,w,'Ordinary');
 insert into public.subscriber_list_memberships(workspace_id,list_id,subscriber_id) values(w,t,s);
 if public.count_campaign_recipients(w,'confirmed',l) <> 1 then raise exception 'Before withdrawal'; end if;
 update public.subscribers set consent_analytics_tracking=false where id=s;
 if public.count_campaign_recipients(w,'confirmed',l) <> 0 or public.count_campaign_recipients(w,'confirmed',t) <> 1
 then raise exception 'Tracking-only withdrawal changed wrong audience'; end if;
 update public.subscribers set consent_analytics_tracking=true where id=s;
 if public.count_campaign_recipients(w,'confirmed',l) <> 0 then raise exception 'Old click restored'; end if;
 begin
   insert into public.subscriber_list_memberships(workspace_id,list_id,subscriber_id) values(w,l,s);
   raise exception 'Manual re-add accepted';
 exception when check_violation then null; end;
end $$;
rollback;
