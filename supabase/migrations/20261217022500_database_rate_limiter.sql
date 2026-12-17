
-- Shared, atomic token buckets without an external service. Keys are HMACs
-- computed on the application server, not raw network addresses or account IDs.
CREATE TABLE public.rate_limit_buckets (
  bucket_key text PRIMARY KEY CHECK (bucket_key ~ '^[0-9a-f]{64}$'),
  tokens double precision NOT NULL CHECK (tokens >= 0 AND tokens <= 1000),
  updated_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE INDEX rate_limit_buckets_expiry_idx ON public.rate_limit_buckets (expires_at);
ALTER TABLE public.rate_limit_buckets ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.rate_limit_buckets FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.rate_limit_buckets TO service_role;

CREATE FUNCTION public.consume_rate_limit(p_key text, p_capacity integer, p_refill double precision)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = '' AS $bucket$
DECLARE
  v_now timestamptz;
  v_tokens double precision;
  v_updated timestamptz;
  v_expiry timestamptz;
  v_allowed boolean;
  v_retry integer;
BEGIN
  IF p_key IS NULL OR p_key !~ '^[0-9a-f]{64}$'
     OR p_capacity IS NULL OR p_capacity NOT BETWEEN 1 AND 1000
     OR p_refill IS NULL OR p_refill > 1000 OR p_refill < p_capacity / 86400.0 THEN
    RAISE EXCEPTION 'Invalid rate limit parameters' USING ERRCODE = '22023';
  END IF;
  -- The conflict update acquires the same row lock as concurrent consumers.
  -- Obtain the time after that lock, not before waiting for another consumer.
  INSERT INTO public.rate_limit_buckets AS b (bucket_key,tokens,updated_at,expires_at)
    VALUES (p_key,p_capacity,clock_timestamp(),clock_timestamp()+interval '1 hour')
  ON CONFLICT (bucket_key) DO UPDATE SET bucket_key=EXCLUDED.bucket_key
  RETURNING b.tokens,b.updated_at,b.expires_at INTO v_tokens,v_updated,v_expiry;

  v_now := greatest(clock_timestamp(),v_updated);
  IF v_expiry <= v_now THEN
    v_tokens := p_capacity;
  ELSE
    v_tokens := least(p_capacity,v_tokens+extract(epoch from (v_now-v_updated))*p_refill);
  END IF;
  v_allowed := v_tokens >= 1;
  IF v_allowed THEN
    v_tokens := v_tokens - 1;
    v_retry := 0;
  ELSE
    v_retry := greatest(1,ceil((1-v_tokens)/p_refill)::integer);
  END IF;
  UPDATE public.rate_limit_buckets SET tokens=v_tokens,updated_at=v_now,
    expires_at=v_now+make_interval(secs=>greatest(3600,ceil(p_capacity/p_refill)))
  WHERE bucket_key=p_key;

  -- Bounded opportunistic cleanup. Never wait for a different active bucket.
  DELETE FROM public.rate_limit_buckets WHERE bucket_key IN (
    SELECT b.bucket_key FROM public.rate_limit_buckets b
      WHERE b.expires_at < v_now AND b.bucket_key <> p_key
      ORDER BY b.expires_at LIMIT 100 FOR UPDATE SKIP LOCKED
  );
  RETURN jsonb_build_object('allowed',v_allowed,'retryAfter',v_retry,
    'remaining',floor(v_tokens)::integer,'limit',p_capacity);
END;
$bucket$;
REVOKE ALL ON FUNCTION public.consume_rate_limit(text,integer,double precision) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.consume_rate_limit(text,integer,double precision) TO service_role;
COMMENT ON TABLE public.rate_limit_buckets IS 'Server-only pseudonymous short-lived rate-limit state. Expired rows are removed opportunistically by consume_rate_limit.';
