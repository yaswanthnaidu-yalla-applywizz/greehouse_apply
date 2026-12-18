CREATE TABLE IF NOT EXISTS public.assistant_submission_recovery_claims (
  run_id UUID PRIMARY KEY REFERENCES public.assistant_runs(id) ON DELETE CASCADE,
  claim_token UUID,
  lease_until TIMESTAMPTZ,
  phase TEXT NOT NULL DEFAULT 'inspect' CHECK (phase IN ('inspect', 'dispatch'))
);

ALTER TABLE public.assistant_submission_recovery_claims ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS assistant_submission_recovery_service_role_only ON public.assistant_submission_recovery_claims;
CREATE POLICY assistant_submission_recovery_service_role_only ON public.assistant_submission_recovery_claims
  FOR ALL TO service_role USING (true) WITH CHECK (true);

CREATE OR REPLACE FUNCTION public.assistant_claim_submission_recovery(
  p_run_id UUID, p_owner_id UUID, p_expected_version INTEGER, p_actor_id UUID
) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions AS $$
DECLARE
  v_run public.assistant_runs%ROWTYPE;
  v_claim public.assistant_submission_recovery_claims%ROWTYPE;
  v_token UUID := gen_random_uuid();
  v_phase TEXT := 'inspect';
BEGIN
  SELECT * INTO v_run FROM public.assistant_runs
  WHERE id = p_run_id AND owner_id = p_owner_id AND version = p_expected_version AND state = 'submitting'
  FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;

  SELECT * INTO v_claim FROM public.assistant_submission_recovery_claims WHERE run_id = p_run_id FOR UPDATE;
  IF FOUND THEN
    IF v_claim.claim_token IS NOT NULL AND v_claim.lease_until > now() THEN RETURN NULL; END IF;
    v_phase := v_claim.phase;
  END IF;

  UPDATE public.assistant_runs
  SET recovery_count = LEAST(recovery_count + 1, 2), version = version + 1, updated_at = now()
  WHERE id = p_run_id AND owner_id = p_owner_id AND version = p_expected_version AND state = 'submitting'
  RETURNING * INTO v_run;
  IF NOT FOUND THEN RETURN NULL; END IF;

  INSERT INTO public.assistant_submission_recovery_claims (run_id, claim_token, lease_until, phase)
  VALUES (p_run_id, v_token, now() + interval '2 minutes', v_phase)
  ON CONFLICT (run_id) DO UPDATE SET claim_token = EXCLUDED.claim_token, lease_until = EXCLUDED.lease_until;
  INSERT INTO public.assistant_run_events (run_id, actor_id, event_type, payload)
  VALUES (p_run_id, p_actor_id, 'submission_recovery_claimed', jsonb_build_object('attempt', v_run.recovery_count, 'phase', v_phase));
  RETURN jsonb_build_object('run', to_jsonb(v_run), 'claim_token', v_token, 'phase', v_phase);
END;
$$;

CREATE OR REPLACE FUNCTION public.assistant_begin_recovery_dispatch(
  p_run_id UUID, p_owner_id UUID, p_expected_version INTEGER, p_claim_token UUID
) RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions AS $$
BEGIN
  UPDATE public.assistant_submission_recovery_claims c
  SET phase = 'dispatch'
  FROM public.assistant_runs r
  WHERE c.run_id = p_run_id AND c.claim_token = p_claim_token AND c.lease_until > now()
    AND r.id = c.run_id AND r.owner_id = p_owner_id AND r.version = p_expected_version AND r.state = 'submitting'
    AND c.phase = 'inspect';
  RETURN FOUND;
END;
$$;

CREATE OR REPLACE FUNCTION public.assistant_recovery_dispatch_is_current(
  p_run_id UUID, p_owner_id UUID, p_expected_version INTEGER, p_claim_token UUID
) RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, extensions AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.assistant_runs r
    JOIN public.assistant_submission_recovery_claims c ON c.run_id = r.id
    WHERE r.id = p_run_id AND r.owner_id = p_owner_id AND r.version = p_expected_version AND r.state = 'submitting'
      AND c.claim_token = p_claim_token AND c.lease_until > now() AND c.phase = 'dispatch'
  );
$$;

CREATE OR REPLACE FUNCTION public.assistant_finish_submission_recovery(
  p_run_id UUID, p_owner_id UUID, p_expected_version INTEGER, p_claim_token UUID,
  p_outcome TEXT, p_actor_id UUID, p_payload JSONB
) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions AS $$
DECLARE
  v_run public.assistant_runs%ROWTYPE;
  v_state TEXT := 'submitting';
  v_event TEXT := 'submission_recovery_observed';
BEGIN
  IF p_outcome NOT IN ('confirmed', 'known_not_submitted', 'uncertain') THEN RETURN NULL; END IF;
  SELECT * INTO v_run FROM public.assistant_runs
  WHERE id = p_run_id AND owner_id = p_owner_id AND version = p_expected_version AND state = 'submitting'
  FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  PERFORM 1 FROM public.assistant_submission_recovery_claims
  WHERE run_id = p_run_id AND claim_token = p_claim_token AND lease_until > now();
  IF NOT FOUND THEN RETURN NULL; END IF;

  IF p_outcome = 'confirmed' THEN
    v_state := 'confirmed'; v_event := 'submission_confirmed';
  ELSIF v_run.recovery_count >= 2 THEN
    v_state := 'unconfirmed'; v_event := 'submission_recovery_exhausted';
  END IF;

  UPDATE public.assistant_runs SET state = v_state, version = version + 1, updated_at = now()
  WHERE id = p_run_id AND owner_id = p_owner_id AND version = p_expected_version AND state = 'submitting'
  RETURNING * INTO v_run;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF v_state <> 'submitting' OR p_outcome <> 'uncertain' THEN
    UPDATE public.assistant_submission_recovery_claims
    SET claim_token = NULL, lease_until = NULL
    WHERE run_id = p_run_id AND claim_token = p_claim_token;
  END IF;
  INSERT INTO public.assistant_run_events (run_id, actor_id, event_type, payload)
  VALUES (p_run_id, p_actor_id, v_event, COALESCE(p_payload, '{}'::jsonb));
  RETURN to_jsonb(v_run);
END;
$$;

REVOKE ALL ON FUNCTION public.assistant_claim_submission_recovery(UUID, UUID, INTEGER, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.assistant_begin_recovery_dispatch(UUID, UUID, INTEGER, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.assistant_recovery_dispatch_is_current(UUID, UUID, INTEGER, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.assistant_finish_submission_recovery(UUID, UUID, INTEGER, UUID, TEXT, UUID, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.assistant_claim_submission_recovery(UUID, UUID, INTEGER, UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.assistant_begin_recovery_dispatch(UUID, UUID, INTEGER, UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.assistant_recovery_dispatch_is_current(UUID, UUID, INTEGER, UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.assistant_finish_submission_recovery(UUID, UUID, INTEGER, UUID, TEXT, UUID, JSONB) TO service_role;
