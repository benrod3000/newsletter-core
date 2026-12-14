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
SQL
psql -v ON_ERROR_STOP=1 -f supabase/migrations/084_delivery_integrity.sql
psql -v ON_ERROR_STOP=1 <<'SQL'
INSERT INTO campaign_jobs VALUES ('00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000002','{"subject":"original"}');
INSERT INTO subscribers (id,workspace_id,email,suppressed,consent_email_marketing,sms_consent) VALUES ('00000000-0000-0000-0000-000000000003','00000000-0000-0000-0000-000000000004','fake@example.invalid',false,true,true);
INSERT INTO campaign_job_recipients (job_id,subscriber_id,workspace_id) VALUES ('00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000003','00000000-0000-0000-0000-000000000004');
DO $$ BEGIN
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
echo "Isolated migration and dispatch reservation checks passed."
