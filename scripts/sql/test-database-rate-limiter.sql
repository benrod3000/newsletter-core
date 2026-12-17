\set ON_ERROR_STOP on
BEGIN;
DO $check$
BEGIN
  IF has_table_privilege('anon','public.rate_limit_buckets','SELECT') OR
     has_table_privilege('authenticated','public.rate_limit_buckets','INSERT') OR
     has_function_privilege('anon','public.consume_rate_limit(text,integer,double precision)','EXECUTE') OR
     has_function_privilege('authenticated','public.consume_rate_limit(text,integer,double precision)','EXECUTE')
  THEN RAISE EXCEPTION 'Client can access limiter'; END IF;
END $check$;
SET LOCAL ROLE service_role;
DO $test$
DECLARE k text := repeat('a',64); v jsonb;
BEGIN
  FOR i IN 1..5 LOOP
    v:=public.consume_rate_limit(k,5,5.0/60);
    IF NOT (v->>'allowed')::boolean OR (v->>'remaining')::integer<>5-i THEN
      RAISE EXCEPTION 'Unexpected consumption %',v;
    END IF;
  END LOOP;
  v:=public.consume_rate_limit(k,5,5.0/60);
  IF (v->>'allowed')::boolean OR (v->>'retryAfter')::integer<1 THEN RAISE EXCEPTION 'Bucket did not reject'; END IF;
  UPDATE public.rate_limit_buckets SET updated_at=clock_timestamp()-interval '30 seconds' WHERE bucket_key=k;
  v:=public.consume_rate_limit(k,5,5.0/60);
  IF NOT (v->>'allowed')::boolean THEN RAISE EXCEPTION 'Bucket did not refill'; END IF;
  INSERT INTO public.rate_limit_buckets VALUES(repeat('b',64),0,clock_timestamp()-interval '2 hours',clock_timestamp()-interval '1 hour');
  v:=public.consume_rate_limit(k,5,5.0/60);
  IF EXISTS(SELECT 1 FROM public.rate_limit_buckets WHERE bucket_key=repeat('b',64)) THEN RAISE EXCEPTION 'Expired bucket not cleaned'; END IF;
  v:=public.consume_rate_limit(repeat('c',64),3,3.0/60);
  IF NOT (v->>'allowed')::boolean OR (v->>'remaining')::integer<>2 THEN RAISE EXCEPTION 'Independent bucket failed'; END IF;
END $test$;
RESET ROLE;
ROLLBACK;
