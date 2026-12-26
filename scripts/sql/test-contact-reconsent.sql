-- Only loaded by the disposable Supabase CI runner, after the erasure races.
-- A request rotates the digest. It does not grant permission or store an address.
ALTER TABLE ci_optout.blocks ADD COLUMN challenge bytea, ADD COLUMN expires_at timestamptz;

CREATE FUNCTION ci_optout.request_email(w uuid, address text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE token uuid := gen_random_uuid();
BEGIN
  UPDATE ci_optout.blocks SET challenge=extensions.digest(token::text,'sha256'),
    expires_at=clock_timestamp()+interval '15 minutes'
    WHERE workspace_id=w AND fingerprint=ANY(ci_optout.tags(w,address));
  IF FOUND THEN RETURN token; END IF;
  RETURN NULL;
END $$;

-- Simulates the explicit confirmation POST. Never call from a GET or import.
CREATE FUNCTION ci_optout.confirm_email(w uuid,address text,token uuid,accepted boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE normalized text := lower(btrim(address));
BEGIN
  IF accepted IS NOT TRUE OR token IS NULL THEN RETURN false; END IF;
  DELETE FROM ci_optout.blocks WHERE workspace_id=w AND fingerprint=ANY(ci_optout.tags(w,normalized))
    AND challenge=extensions.digest(token::text,'sha256') AND expires_at>clock_timestamp();
  IF NOT FOUND THEN RETURN false; END IF;
  INSERT INTO public.subscribers(workspace_id,email,confirmed,suppressed,consent_email_marketing,
      consent_analytics_tracking,sms_consent,consented_at,consent_source,consent_version,consent_text)
    VALUES(w,normalized,true,false,true,false,false,clock_timestamp(),'email_reconfirmation',
      'email-rejoin-v1','I want to receive marketing emails from this sender again.');
  IF NOT FOUND THEN RAISE EXCEPTION 'missing confirmed contact'; END IF;
  RETURN true;
EXCEPTION WHEN unique_violation THEN
  -- Roll back the marker deletion too. Never overwrite another record.
  RETURN false;
END $$;
REVOKE ALL ON FUNCTION ci_optout.request_email(uuid,text), ci_optout.confirm_email(uuid,text,uuid,boolean)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION ci_optout.request_email(uuid,text), ci_optout.confirm_email(uuid,text,uuid,boolean)
  TO service_role;

DO $$
DECLARE
  w uuid := 'f0000000-0000-4000-8000-000000000002';
  addr text := 'race@example.invalid';
  expired uuid;
  replaced uuid;
  fresh uuid;
BEGIN
  IF has_function_privilege('anon','ci_optout.request_email(uuid,text)','EXECUTE')
    OR has_function_privilege('authenticated','ci_optout.confirm_email(uuid,text,uuid,boolean)','EXECUTE')
    THEN RAISE EXCEPTION 'untrusted challenge access'; END IF;
  expired := ci_optout.request_email(w,addr);
  UPDATE ci_optout.blocks SET expires_at=now()-interval '1 minute'
    WHERE workspace_id=w AND fingerprint=ci_optout.tag(w,addr);
  IF expired IS NULL OR ci_optout.confirm_email(w,addr,expired,true)
    THEN RAISE EXCEPTION 'expired confirmation accepted'; END IF;
  replaced := ci_optout.request_email(w,addr);
  fresh := ci_optout.request_email(w,addr);
  IF fresh IS NULL OR replaced IS NULL OR fresh=replaced
    OR ci_optout.confirm_email(w,addr,replaced,true)
    OR ci_optout.confirm_email(w,addr,fresh,false)
    OR ci_optout.confirm_email(w,addr,fresh,NULL)
    OR ci_optout.confirm_email(gen_random_uuid(),addr,fresh,true)
    OR ci_optout.confirm_email(w,'second@example.invalid',fresh,true)
    OR ci_optout.confirm_email(w,addr,gen_random_uuid(),true)
    THEN RAISE EXCEPTION 'invalid confirmation accepted'; END IF;
  IF ci_optout.try_import(w,addr) <> 'blocked' OR EXISTS
    (SELECT FROM public.subscribers WHERE workspace_id=w AND email=addr)
    THEN RAISE EXCEPTION 'request lifted suppression'; END IF;
  IF NOT ci_optout.confirm_email(w,upper(addr),fresh,true)
    THEN RAISE EXCEPTION 'valid confirmation refused'; END IF;
  IF ci_optout.confirm_email(w,addr,fresh,true) OR NOT EXISTS (
    SELECT FROM public.subscribers WHERE workspace_id=w AND email=addr AND confirmed
      AND NOT suppressed AND consent_email_marketing AND NOT consent_analytics_tracking
      AND sms_consent IS FALSE AND consented_at IS NOT NULL AND consent_version='email-rejoin-v1'
      AND consent_source='email_reconfirmation' AND consent_text IS NOT NULL)
    THEN RAISE EXCEPTION 'incorrect permission scope or token replay'; END IF;
END $$;

-- Rotate while a real fixture challenge is outstanding. The older key remains
-- necessary for other deleted addresses, even after this challenge completes.
DO $$
DECLARE
  w uuid := 'f0000000-0000-4000-8000-000000000002';
  old_addr text := 'prior-key@example.invalid';
  new_addr text := 'after-rotation@example.invalid';
  original bytea := ci_optout.tag(w,old_addr);
  proof uuid;
BEGIN
  INSERT INTO ci_optout.blocks(workspace_id,fingerprint) VALUES(w,original);
  proof := ci_optout.request_email(w,old_addr);
  PERFORM ci_optout.rotate_for_test(2);
  IF ci_optout.tag(w,old_addr)=original THEN RAISE EXCEPTION 'active key unchanged'; END IF;
  INSERT INTO ci_optout.blocks(workspace_id,fingerprint) VALUES(w,ci_optout.tag(w,new_addr));
  IF ci_optout.try_import(w,old_addr)<>'blocked' OR ci_optout.try_import(w,new_addr)<>'blocked'
    THEN RAISE EXCEPTION 'rotation lost a marker'; END IF;
  BEGIN
    DELETE FROM vault.secrets WHERE id=(SELECT vault_id FROM ci_optout.versions WHERE generation=1);
    PERFORM ci_optout.try_import(w,old_addr);
    RAISE EXCEPTION 'missing historical key allowed import';
  EXCEPTION WHEN SQLSTATE 'Z0097' THEN NULL;
  END;
  BEGIN
    DELETE FROM ci_optout.versions WHERE generation=1;
    RAISE EXCEPTION 'historical key registry entry removed';
  EXCEPTION WHEN SQLSTATE 'Z0098' THEN NULL;
  END;
  BEGIN
    PERFORM vault.update_secret((SELECT vault_id FROM ci_optout.versions WHERE generation=2),
      encode(extensions.gen_random_bytes(32),'hex'));
    PERFORM ci_optout.try_import(w,new_addr);
    RAISE EXCEPTION 'unexpected key allowed import';
  EXCEPTION WHEN SQLSTATE 'Z0097' THEN NULL;
  END;
  IF NOT ci_optout.confirm_email(w,old_addr,proof,true) THEN RAISE EXCEPTION 'old challenge lost'; END IF;
  IF ci_optout.try_import(w,new_addr)<>'blocked' THEN RAISE EXCEPTION 'unrelated marker lost'; END IF;
END $$;
