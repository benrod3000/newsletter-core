#!/usr/bin/env bash
set -euo pipefail
[[ "${PGHOST:-}" == "127.0.0.1" && "${PGDATABASE:-}" == "delivery_test" ]] || exit 2
psql -v ON_ERROR_STOP=1 <<'SQL'
CREATE ROLE service_role;
CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE TABLE campaigns (id uuid PRIMARY KEY);
CREATE TABLE campaign_jobs (id uuid PRIMARY KEY);
CREATE TABLE subscribers (id uuid PRIMARY KEY, workspace_id uuid, email text, unsubscribe_token text, first_name text, last_name text, date_of_birth text, phone_number text, country text, region text, city text, timezone text, suppressed boolean, consent_email_marketing boolean, sms_consent boolean);
CREATE TABLE campaign_job_recipients (job_id uuid, subscriber_id uuid, workspace_id uuid, status text DEFAULT 'pending', error text, updated_at timestamptz, claimed_at timestamptz, attempts integer DEFAULT 0, PRIMARY KEY(job_id, subscriber_id));
-- Minimal pre-existing RPC fixtures; full-schema CI checks real definitions.
CREATE FUNCTION public.campaign_audience(uuid,text,uuid,text,text[],text[],double precision,double precision,double precision,text) RETURNS integer LANGUAGE sql SECURITY DEFINER AS 'SELECT 0';
GRANT EXECUTE ON FUNCTION public.campaign_audience(uuid,text,uuid,text,text[],text[],double precision,double precision,double precision,text) TO anon, authenticated;
CREATE FUNCTION public.enqueue_campaign_recipients(uuid,uuid,text,uuid,text,text[],text[],double precision,double precision,double precision,text) RETURNS integer LANGUAGE sql SECURITY DEFINER AS 'SELECT 0';
GRANT EXECUTE ON FUNCTION public.enqueue_campaign_recipients(uuid,uuid,text,uuid,text,text[],text[],double precision,double precision,double precision,text) TO anon, authenticated;
CREATE FUNCTION public.defer_campaign_recipients(uuid,uuid[]) RETURNS integer LANGUAGE sql SECURITY DEFINER AS 'SELECT 0';
GRANT EXECUTE ON FUNCTION public.defer_campaign_recipients(uuid,uuid[]) TO anon, authenticated;
SQL
psql -v ON_ERROR_STOP=1 -f supabase/migrations/084_delivery_integrity.sql
psql -v ON_ERROR_STOP=1 <<'SQL'
INSERT INTO campaign_jobs VALUES ('00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000002','{"subject":"original"}');
INSERT INTO subscribers (id,workspace_id,email,suppressed,consent_email_marketing,sms_consent) VALUES ('00000000-0000-0000-0000-000000000003','00000000-0000-0000-0000-000000000004','fake@example.invalid',false,true,true);
INSERT INTO campaign_job_recipients (job_id,subscriber_id,workspace_id) VALUES ('00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000003','00000000-0000-0000-0000-000000000004');
DO $$ BEGIN
  IF has_function_privilege('anon','public.campaign_audience(uuid,text,uuid,text,text[],text[],double precision,double precision,double precision,text)','EXECUTE') OR has_function_privilege('authenticated','public.campaign_audience(uuid,text,uuid,text,text[],text[],double precision,double precision,double precision,text)','EXECUTE') OR NOT has_function_privilege('service_role','public.campaign_audience(uuid,text,uuid,text,text[],text[],double precision,double precision,double precision,text)','EXECUTE') THEN RAISE EXCEPTION 'incorrect RPC grants: campaign_audience(uuid,text,uuid,text,text[],text[],double precision,double precision,double precision,text)'; END IF;
  IF has_function_privilege('anon','public.enqueue_campaign_recipients(uuid,uuid,text,uuid,text,text[],text[],double precision,double precision,double precision,text)','EXECUTE') OR has_function_privilege('authenticated','public.enqueue_campaign_recipients(uuid,uuid,text,uuid,text,text[],text[],double precision,double precision,double precision,text)','EXECUTE') OR NOT has_function_privilege('service_role','public.enqueue_campaign_recipients(uuid,uuid,text,uuid,text,text[],text[],double precision,double precision,double precision,text)','EXECUTE') THEN RAISE EXCEPTION 'incorrect RPC grants: enqueue_campaign_recipients(uuid,uuid,text,uuid,text,text[],text[],double precision,double precision,double precision,text)'; END IF;
  IF has_function_privilege('anon','public.defer_campaign_recipients(uuid,uuid[])','EXECUTE') OR has_function_privilege('authenticated','public.defer_campaign_recipients(uuid,uuid[])','EXECUTE') OR NOT has_function_privilege('service_role','public.defer_campaign_recipients(uuid,uuid[])','EXECUTE') THEN RAISE EXCEPTION 'incorrect RPC grants: defer_campaign_recipients(uuid,uuid[])'; END IF;
  BEGIN
    UPDATE campaign_jobs SET delivery_snapshot = '{"subject":"changed"}';
    RAISE EXCEPTION 'snapshot mutation succeeded';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'Delivery snapshot is immutable' THEN RAISE; END IF;
  END;
  IF has_function_privilege('anon','public.claim_campaign_recipients(uuid,integer,integer,integer,text)','EXECUTE') THEN RAISE EXCEPTION 'anonymous claim access'; END IF;
  IF has_function_privilege('authenticated','public.claim_campaign_recipients(uuid,integer,integer,integer,text)','EXECUTE') THEN RAISE EXCEPTION 'authenticated claim access'; END IF;
END $$;
SQL
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
reserve="UPDATE campaign_job_recipients SET dispatch_started_at=now() WHERE dispatch_started_at IS NULL AND status='pending' RETURNING subscriber_id"
psql -Atq -v ON_ERROR_STOP=1 -c "$reserve" > "$tmp/a" &
a=$!
psql -Atq -v ON_ERROR_STOP=1 -c "$reserve" > "$tmp/b" &
b=$!
wait "$a"; wait "$b"
[[ $(cat "$tmp/a" "$tmp/b" | grep -c '00000000-0000-0000-0000-000000000003') == 1 ]]
psql -v ON_ERROR_STOP=1 <<'SQL'
UPDATE subscribers SET consent_email_marketing=false;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM claim_campaign_recipients('00000000-0000-0000-0000-000000000001')) THEN RAISE EXCEPTION 'fenced recipient reclaimed'; END IF;
  IF EXISTS (SELECT 1 FROM campaign_job_recipients WHERE status <> 'pending') THEN RAISE EXCEPTION 'uncertain recipient retired'; END IF;
END $$;
SQL
psql -v ON_ERROR_STOP=1 <<'SQL'
INSERT INTO subscribers (id,workspace_id,email,suppressed,consent_email_marketing,sms_consent) VALUES
 ('00000000-0000-0000-0000-000000000005','00000000-0000-0000-0000-000000000004','eligible@example.invalid',false,true,true),
 ('00000000-0000-0000-0000-000000000006','00000000-0000-0000-0000-000000000099','other@example.invalid',false,true,true),
 ('00000000-0000-0000-0000-000000000007','00000000-0000-0000-0000-000000000004','revoked@example.invalid',false,false,true);
INSERT INTO campaign_job_recipients (job_id,subscriber_id,workspace_id) SELECT '00000000-0000-0000-0000-000000000001',id,'00000000-0000-0000-0000-000000000004' FROM subscribers WHERE id IN ('00000000-0000-0000-0000-000000000005','00000000-0000-0000-0000-000000000006','00000000-0000-0000-0000-000000000007');
DO $$ DECLARE ids uuid[]; BEGIN
 SELECT array_agg(subscriber_id) INTO ids FROM claim_campaign_recipients('00000000-0000-0000-0000-000000000001');
 IF ids IS DISTINCT FROM ARRAY['00000000-0000-0000-0000-000000000005'::uuid] THEN RAISE EXCEPTION 'claim returned incorrect audience: %',ids; END IF;
 IF NOT EXISTS (SELECT 1 FROM campaign_job_recipients WHERE subscriber_id='00000000-0000-0000-0000-000000000007' AND status='failed') THEN RAISE EXCEPTION 'revoked recipient not retired'; END IF;
 BEGIN
  INSERT INTO campaign_jobs VALUES ('00000000-0000-0000-0000-000000000008','00000000-0000-0000-0000-000000000002',NULL);
  RAISE EXCEPTION 'duplicate attempt accepted';
 EXCEPTION WHEN unique_violation THEN NULL;
 END;
END $$;

-- Both workers disappeared. Only #3 had started provider dispatch.
UPDATE campaign_job_recipients SET claimed_at = now() - interval '2 days'
WHERE subscriber_id IN ('00000000-0000-0000-0000-000000000003','00000000-0000-0000-0000-000000000005');
UPDATE subscribers SET consent_email_marketing = false WHERE id = '00000000-0000-0000-0000-000000000005';
UPDATE subscribers SET consent_email_marketing = true WHERE id = '00000000-0000-0000-0000-000000000003';
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM claim_campaign_recipients('00000000-0000-0000-0000-000000000001')) THEN
    RAISE EXCEPTION 'stale recovery reclaimed a reserved or unsubscribed recipient';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM campaign_job_recipients WHERE subscriber_id='00000000-0000-0000-0000-000000000005' AND status='failed' AND dispatch_started_at IS NULL) THEN
    RAISE EXCEPTION 'unsubscribe after claim did not retire the unsent recipient';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM campaign_job_recipients WHERE subscriber_id='00000000-0000-0000-0000-000000000003' AND status='pending' AND dispatch_started_at IS NOT NULL) THEN
    RAISE EXCEPTION 'resubscription cleared an uncertain dispatch';
  END IF;
END $$;
UPDATE subscribers SET consent_email_marketing = true WHERE id = '00000000-0000-0000-0000-000000000005';
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM claim_campaign_recipients('00000000-0000-0000-0000-000000000001')) THEN
    RAISE EXCEPTION 'resubscription revived a prior campaign';
  END IF;
END $$;
SQL
echo "Stale recovery, unsubscribe and resubscription checks passed."
echo "Isolated migration, workspace claim, consent and dispatch reservation checks passed."
