-- Migration 055: Ensure all Greenhouse tables use the gh_ prefix in public schema
-- Safe to run on both restored Supabase DB2 dumps and fresh/sandbox databases.

DO $$
DECLARE
  pair RECORD;
BEGIN
  FOR pair IN
    SELECT * FROM (VALUES
      ('profiles', 'gh_profiles'),
      ('candidate_resume_parsed', 'gh_candidate_resume_parsed'),
      ('ingest_runs', 'gh_ingest_runs'),
      ('system_config', 'gh_system_config'),
      ('system_worker_heartbeats', 'gh_system_worker_heartbeats'),
      ('assistant_runs', 'gh_assistant_runs'),
      ('assistant_run_events', 'gh_assistant_run_events'),
      ('assistant_submission_recovery_claims', 'gh_assistant_submission_recovery_claims')
    ) AS t(old_name, new_name)
  LOOP
    IF to_regclass('public.' || pair.old_name) IS NOT NULL
       AND to_regclass('public.' || pair.new_name) IS NULL THEN
      EXECUTE format('ALTER TABLE public.%I RENAME TO %I', pair.old_name, pair.new_name);
    END IF;
  END LOOP;
END
$$;

CREATE OR REPLACE FUNCTION public.capture_gh_application_stats()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_ca_email TEXT;
  v_manager_email TEXT;
  v_event_date DATE;
BEGIN
  -- Guard: Ignore FILTERED_OUT applications completely on insert and status transitions
  IF NEW.status = 'FILTERED_OUT' THEN
    RETURN NEW;
  END IF;

  SELECT lower(trim(COALESCE(NULLIF(NEW.assigned_ca_email, ''), p.ca_email, '')))
  INTO v_ca_email
  FROM (SELECT 1) AS seed
  LEFT JOIN gh_profiles p ON p.applywizz_id = NEW.applywizz_id;

  SELECT lower(trim(COALESCE(u.manager_email, '')))
  INTO v_manager_email
  FROM gh_users u
  WHERE lower(trim(u.email)) = v_ca_email
    AND lower(trim(u.role)) = 'operator'
  LIMIT 1;

  IF TG_OP = 'INSERT' THEN
    v_event_date := timezone('Asia/Kolkata', COALESCE(NEW.created_at, statement_timestamp()))::date;
    PERFORM public.record_gh_application_stat(
      v_event_date, NEW.id, NEW.applywizz_id, 'total', v_manager_email, v_ca_email
    );
    RETURN NEW;
  END IF;

  IF OLD.status IS NOT DISTINCT FROM NEW.status THEN
    RETURN NEW;
  END IF;

  v_event_date := timezone('Asia/Kolkata', statement_timestamp())::date;
  IF NEW.status NOT IN ('READY_FOR_REVIEW', 'SKIPPED', 'FILTERED_OUT') THEN
    PERFORM public.record_gh_application_stat(
      v_event_date, NEW.id, NEW.applywizz_id, 'submitted', v_manager_email, v_ca_email
    );
  END IF;
  IF NEW.status IN ('APPLIED', 'EMAIL_PROOF_PENDING') THEN
    PERFORM public.record_gh_application_stat(
      v_event_date, NEW.id, NEW.applywizz_id, 'applied', v_manager_email, v_ca_email
    );
  END IF;
  IF NEW.status = 'FAILED' THEN
    PERFORM public.record_gh_application_stat(
      v_event_date, NEW.id, NEW.applywizz_id, 'failed', v_manager_email, v_ca_email
    );
  END IF;

  RETURN NEW;
END;
$$;


CREATE OR REPLACE FUNCTION public.assistant_create_run(
  p_owner_id UUID, p_owner_role TEXT, p_action TEXT, p_ats TEXT, p_url TEXT, p_awl_id TEXT
) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions AS $$
DECLARE v_run public.gh_assistant_runs%ROWTYPE;
BEGIN
  INSERT INTO public.gh_assistant_runs (owner_id, owner_role, action, ats, url, awl_id)
  VALUES (p_owner_id, p_owner_role, p_action, p_ats, p_url, p_awl_id)
  RETURNING * INTO v_run;
  INSERT INTO public.gh_assistant_run_events (run_id, actor_id, event_type, payload)
  VALUES (v_run.id, p_owner_id, 'run_created', jsonb_build_object('action', p_action));
  RETURN to_jsonb(v_run);
END;
$$;

CREATE OR REPLACE FUNCTION public.assistant_append_event(
  p_run_id UUID, p_owner_id UUID, p_actor_id UUID, p_event_type TEXT, p_payload JSONB
) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions AS $$
DECLARE v_event public.gh_assistant_run_events%ROWTYPE;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.gh_assistant_runs WHERE id = p_run_id AND owner_id = p_owner_id) THEN
    RETURN NULL;
  END IF;
  INSERT INTO public.gh_assistant_run_events (run_id, actor_id, event_type, payload)
  VALUES (p_run_id, p_actor_id, p_event_type, COALESCE(p_payload, '{}'::jsonb))
  RETURNING * INTO v_event;
  RETURN to_jsonb(v_event);
END;
$$;

CREATE OR REPLACE FUNCTION public.assistant_transition_run(
  p_run_id UUID, p_owner_id UUID, p_expected_version INTEGER, p_expected_state TEXT, p_state TEXT,
  p_actor_id UUID, p_event_type TEXT, p_payload JSONB
) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions AS $$
DECLARE v_run public.gh_assistant_runs%ROWTYPE;
BEGIN
  IF NOT (
    (p_expected_state = 'awaiting_input' AND p_state IN ('scanning', 'failed', 'cancelled')) OR
    (p_expected_state = 'scanning' AND p_state IN ('resolving', 'awaiting_captcha', 'failed', 'cancelled')) OR
    (p_expected_state = 'resolving' AND p_state IN ('answering', 'awaiting_confirmation', 'awaiting_captcha', 'failed', 'cancelled')) OR
    (p_expected_state = 'answering' AND p_state IN ('resolving', 'awaiting_confirmation', 'failed')) OR
    (p_expected_state = 'awaiting_confirmation' AND p_state IN ('answering', 'confirmation_recorded', 'failed', 'cancelled')) OR
    (p_expected_state = 'confirmation_recorded' AND p_state IN ('submitting', 'cancelled')) OR
    (p_expected_state = 'submitting' AND p_state IN ('awaiting_captcha', 'confirmed', 'unconfirmed', 'failed', 'cancelled')) OR
    (p_expected_state = 'awaiting_captcha' AND p_state IN ('scanning', 'resolving', 'submitting', 'failed', 'cancelled'))
  ) THEN
    RETURN NULL;
  END IF;

  UPDATE public.gh_assistant_runs
  SET state = p_state, version = version + 1, updated_at = now()
  WHERE id = p_run_id AND owner_id = p_owner_id AND version = p_expected_version AND state = p_expected_state
  RETURNING * INTO v_run;
  IF NOT FOUND THEN RETURN NULL; END IF;
  INSERT INTO public.gh_assistant_run_events (run_id, actor_id, event_type, payload)
  VALUES (p_run_id, p_actor_id, p_event_type, COALESCE(p_payload, '{}'::jsonb));
  RETURN to_jsonb(v_run);
END;
$$;

CREATE OR REPLACE FUNCTION public.assistant_reclaim_answer(
  p_run_id UUID, p_owner_id UUID, p_expected_version INTEGER, p_actor_id UUID, p_payload JSONB
) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions AS $$
DECLARE v_run public.gh_assistant_runs%ROWTYPE;
BEGIN
  UPDATE public.gh_assistant_runs
  SET version = version + 1, updated_at = now()
  WHERE id = p_run_id AND owner_id = p_owner_id AND version = p_expected_version
    AND state = 'answering' AND updated_at < now() - interval '5 minutes'
  RETURNING * INTO v_run;
  IF NOT FOUND THEN RETURN NULL; END IF;

  INSERT INTO public.gh_assistant_run_events (run_id, actor_id, event_type, payload)
  VALUES (p_run_id, p_actor_id, 'answer_reclaimed', COALESCE(p_payload, '{}'::jsonb));
  RETURN to_jsonb(v_run);
END;
$$;

CREATE OR REPLACE FUNCTION public.assistant_heartbeat_answer(
  p_run_id UUID, p_owner_id UUID, p_expected_version INTEGER
) RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions AS $$
BEGIN
  UPDATE public.gh_assistant_runs
  SET updated_at = now()
  WHERE id = p_run_id AND owner_id = p_owner_id AND version = p_expected_version AND state = 'answering';
  RETURN FOUND;
END;
$$;

CREATE OR REPLACE FUNCTION public.assistant_append_answer_failure(
  p_run_id UUID, p_owner_id UUID, p_expected_version INTEGER, p_actor_id UUID, p_payload JSONB
) RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions AS $$
DECLARE v_owned BOOLEAN;
BEGIN
  SELECT true INTO v_owned
  FROM public.gh_assistant_runs
  WHERE id = p_run_id AND owner_id = p_owner_id AND version = p_expected_version AND state = 'answering'
  FOR UPDATE;
  IF NOT COALESCE(v_owned, false) THEN RETURN false; END IF;
  INSERT INTO public.gh_assistant_run_events (run_id, actor_id, event_type, payload)
  VALUES (p_run_id, p_actor_id, 'answer_save_failed', COALESCE(p_payload, '{}'::jsonb));
  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION public.assistant_save_reserved_answer(
  p_run_id UUID, p_owner_id UUID, p_expected_version INTEGER, p_fingerprint TEXT,
  p_question_label TEXT, p_field_type TEXT, p_answer TEXT
) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions AS $$
DECLARE
  v_run public.gh_assistant_runs%ROWTYPE;
  v_reservation JSONB;
  v_answer public.gh_candidate_qa_bank%ROWTYPE;
BEGIN
  SELECT * INTO v_run FROM public.gh_assistant_runs
  WHERE id = p_run_id AND owner_id = p_owner_id AND version = p_expected_version AND state = 'answering'
  FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;

  SELECT payload INTO v_reservation FROM public.gh_assistant_run_events
  WHERE run_id = p_run_id AND event_type IN ('answer_reserved', 'answer_reclaimed')
  ORDER BY id DESC LIMIT 1;
  IF v_run.awl_id IS NULL OR v_reservation->>'fingerprint' IS DISTINCT FROM p_fingerprint OR
     v_reservation->>'answer' IS DISTINCT FROM p_answer THEN
    RETURN NULL;
  END IF;

  UPDATE public.gh_assistant_runs SET updated_at = now() WHERE id = p_run_id;
  INSERT INTO public.gh_candidate_qa_bank (
    applywizz_id, question_fingerprint, question_label, field_type, value, source, confidence, updated_at
  ) VALUES (
    v_run.awl_id, p_fingerprint, p_question_label, p_field_type, p_answer, 'manual', 1.000, now()
  )
  ON CONFLICT (applywizz_id, question_fingerprint) DO UPDATE SET
    question_label = EXCLUDED.question_label,
    field_type = EXCLUDED.field_type,
    value = EXCLUDED.value,
    source = 'manual',
    confidence = 1.000,
    updated_at = now()
  RETURNING * INTO v_answer;
  RETURN to_jsonb(v_answer);
END;
$$;

CREATE OR REPLACE FUNCTION public.assistant_complete_answer(
  p_run_id UUID, p_owner_id UUID, p_expected_version INTEGER, p_state TEXT, p_actor_id UUID,
  p_answer_payload JSONB, p_resolution_payload JSONB, p_transition_type TEXT, p_transition_payload JSONB
) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions AS $$
DECLARE v_run public.gh_assistant_runs%ROWTYPE;
BEGIN
  IF p_state NOT IN ('resolving', 'awaiting_confirmation') THEN RETURN NULL; END IF;
  UPDATE public.gh_assistant_runs
  SET state = p_state, version = version + 1, updated_at = now()
  WHERE id = p_run_id AND owner_id = p_owner_id AND version = p_expected_version AND state = 'answering'
    AND (p_state <> 'awaiting_confirmation' OR action = 'apply')
  RETURNING * INTO v_run;
  IF NOT FOUND THEN RETURN NULL; END IF;

  INSERT INTO public.gh_assistant_run_events (run_id, actor_id, event_type, payload)
  VALUES
    (p_run_id, p_actor_id, 'answer_saved', COALESCE(p_answer_payload, '{}'::jsonb)),
    (p_run_id, p_actor_id, 'resolution_ready', COALESCE(p_resolution_payload, '{}'::jsonb)),
    (p_run_id, p_actor_id, p_transition_type, COALESCE(p_transition_payload, '{}'::jsonb));
  RETURN to_jsonb(v_run);
END;
$$;

CREATE OR REPLACE FUNCTION public.assistant_update_progress(
  p_run_id UUID, p_owner_id UUID, p_expected_version INTEGER, p_expected_state TEXT,
  p_template_snapshot JSONB, p_application_id UUID, p_recovery_count INTEGER,
  p_actor_id UUID, p_event_type TEXT, p_payload JSONB
) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions AS $$
DECLARE v_run public.gh_assistant_runs%ROWTYPE;
BEGIN
  IF p_recovery_count IS NOT NULL AND p_recovery_count NOT BETWEEN 0 AND 2 THEN
    RAISE EXCEPTION 'Assistant recovery count must be between 0 and 2';
  END IF;
  IF p_expected_state IN ('confirmed', 'unconfirmed', 'failed', 'cancelled') THEN
    RETURN NULL;
  END IF;

  UPDATE public.gh_assistant_runs
  SET template_snapshot = CASE
        WHEN NOT template_snapshot_set AND p_template_snapshot IS NOT NULL THEN p_template_snapshot
        ELSE template_snapshot
      END,
      template_snapshot_set = template_snapshot_set OR p_template_snapshot IS NOT NULL,
      application_id = COALESCE(p_application_id, application_id),
      recovery_count = COALESCE(p_recovery_count, recovery_count),
      version = version + 1,
      updated_at = now()
  WHERE id = p_run_id AND owner_id = p_owner_id
    AND version = p_expected_version AND state = p_expected_state
    AND (p_recovery_count IS NULL OR p_recovery_count >= recovery_count)
  RETURNING * INTO v_run;
  IF NOT FOUND THEN RETURN NULL; END IF;

  INSERT INTO public.gh_assistant_run_events (run_id, actor_id, event_type, payload)
  VALUES (p_run_id, p_actor_id, p_event_type, COALESCE(p_payload, '{}'::jsonb));
  RETURN to_jsonb(v_run);
END;
$$;

CREATE OR REPLACE FUNCTION public.assistant_update_inputs(
  p_run_id UUID, p_owner_id UUID, p_expected_version INTEGER, p_ats TEXT, p_url TEXT, p_awl_id TEXT,
  p_actor_id UUID, p_payload JSONB
) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions AS $$
DECLARE v_run public.gh_assistant_runs%ROWTYPE;
BEGIN
  UPDATE public.gh_assistant_runs
  SET ats = COALESCE(ats, p_ats),
      url = COALESCE(url, p_url),
      awl_id = COALESCE(awl_id, p_awl_id),
      version = version + 1,
      updated_at = now()
  WHERE id = p_run_id AND owner_id = p_owner_id
    AND version = p_expected_version AND state = 'awaiting_input'
    AND (p_ats IS NULL OR ats IS NULL OR ats = p_ats)
    AND (p_url IS NULL OR url IS NULL OR url = p_url)
    AND (p_awl_id IS NULL OR awl_id IS NULL OR awl_id = p_awl_id)
  RETURNING * INTO v_run;
  IF NOT FOUND THEN RETURN NULL; END IF;

  INSERT INTO public.gh_assistant_run_events (run_id, actor_id, event_type, payload)
  VALUES (p_run_id, p_actor_id, 'input_received', COALESCE(p_payload, '{}'::jsonb));
  RETURN to_jsonb(v_run);
END;
$$;

REVOKE ALL ON FUNCTION public.assistant_create_run(UUID, TEXT, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.assistant_append_event(UUID, UUID, UUID, TEXT, JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.assistant_transition_run(UUID, UUID, INTEGER, TEXT, TEXT, UUID, TEXT, JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.assistant_update_progress(UUID, UUID, INTEGER, TEXT, JSONB, UUID, INTEGER, UUID, TEXT, JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.assistant_update_inputs(UUID, UUID, INTEGER, TEXT, TEXT, TEXT, UUID, JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.assistant_reclaim_answer(UUID, UUID, INTEGER, UUID, JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.assistant_heartbeat_answer(UUID, UUID, INTEGER) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.assistant_append_answer_failure(UUID, UUID, INTEGER, UUID, JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.assistant_save_reserved_answer(UUID, UUID, INTEGER, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.assistant_complete_answer(UUID, UUID, INTEGER, TEXT, UUID, JSONB, JSONB, TEXT, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.assistant_create_run(UUID, TEXT, TEXT, TEXT, TEXT, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.assistant_append_event(UUID, UUID, UUID, TEXT, JSONB) TO service_role;
GRANT EXECUTE ON FUNCTION public.assistant_transition_run(UUID, UUID, INTEGER, TEXT, TEXT, UUID, TEXT, JSONB) TO service_role;
GRANT EXECUTE ON FUNCTION public.assistant_update_progress(UUID, UUID, INTEGER, TEXT, JSONB, UUID, INTEGER, UUID, TEXT, JSONB) TO service_role;
GRANT EXECUTE ON FUNCTION public.assistant_update_inputs(UUID, UUID, INTEGER, TEXT, TEXT, TEXT, UUID, JSONB) TO service_role;
GRANT EXECUTE ON FUNCTION public.assistant_reclaim_answer(UUID, UUID, INTEGER, UUID, JSONB) TO service_role;
GRANT EXECUTE ON FUNCTION public.assistant_heartbeat_answer(UUID, UUID, INTEGER) TO service_role;
GRANT EXECUTE ON FUNCTION public.assistant_append_answer_failure(UUID, UUID, INTEGER, UUID, JSONB) TO service_role;
GRANT EXECUTE ON FUNCTION public.assistant_save_reserved_answer(UUID, UUID, INTEGER, TEXT, TEXT, TEXT, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.assistant_complete_answer(UUID, UUID, INTEGER, TEXT, UUID, JSONB, JSONB, TEXT, JSONB) TO service_role;

CREATE OR REPLACE FUNCTION public.assistant_claim_submission_recovery(
  p_run_id UUID, p_owner_id UUID, p_expected_version INTEGER, p_actor_id UUID
) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions AS $$
DECLARE
  v_run public.gh_assistant_runs%ROWTYPE;
  v_claim public.gh_assistant_submission_recovery_claims%ROWTYPE;
  v_token UUID := gen_random_uuid();
  v_phase TEXT := 'inspect';
BEGIN
  SELECT * INTO v_run FROM public.gh_assistant_runs
  WHERE id = p_run_id AND owner_id = p_owner_id AND version = p_expected_version AND state = 'submitting'
  FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;

  SELECT * INTO v_claim FROM public.gh_assistant_submission_recovery_claims WHERE run_id = p_run_id FOR UPDATE;
  IF FOUND THEN
    IF v_claim.claim_token IS NOT NULL AND v_claim.lease_until > now() THEN RETURN NULL; END IF;
    v_phase := v_claim.phase;
  END IF;

  UPDATE public.gh_assistant_runs
  SET recovery_count = LEAST(recovery_count + 1, 2), version = version + 1, updated_at = now()
  WHERE id = p_run_id AND owner_id = p_owner_id AND version = p_expected_version AND state = 'submitting'
  RETURNING * INTO v_run;
  IF NOT FOUND THEN RETURN NULL; END IF;

  INSERT INTO public.gh_assistant_submission_recovery_claims (run_id, claim_token, lease_until, phase)
  VALUES (p_run_id, v_token, now() + interval '2 minutes', v_phase)
  ON CONFLICT (run_id) DO UPDATE SET claim_token = EXCLUDED.claim_token, lease_until = EXCLUDED.lease_until;
  INSERT INTO public.gh_assistant_run_events (run_id, actor_id, event_type, payload)
  VALUES (p_run_id, p_actor_id, 'submission_recovery_claimed', jsonb_build_object('attempt', v_run.recovery_count, 'phase', v_phase));
  RETURN jsonb_build_object('run', to_jsonb(v_run), 'claim_token', v_token, 'phase', v_phase);
END;
$$;

CREATE OR REPLACE FUNCTION public.assistant_begin_recovery_dispatch(
  p_run_id UUID, p_owner_id UUID, p_expected_version INTEGER, p_claim_token UUID
) RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions AS $$
BEGIN
  UPDATE public.gh_assistant_submission_recovery_claims c
  SET phase = 'dispatch'
  FROM public.gh_assistant_runs r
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
    FROM public.gh_assistant_runs r
    JOIN public.gh_assistant_submission_recovery_claims c ON c.run_id = r.id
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
  v_run public.gh_assistant_runs%ROWTYPE;
  v_state TEXT := 'submitting';
  v_event TEXT := 'submission_recovery_observed';
BEGIN
  IF p_outcome NOT IN ('confirmed', 'known_not_submitted', 'uncertain') THEN RETURN NULL; END IF;
  SELECT * INTO v_run FROM public.gh_assistant_runs
  WHERE id = p_run_id AND owner_id = p_owner_id AND version = p_expected_version AND state = 'submitting'
  FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  PERFORM 1 FROM public.gh_assistant_submission_recovery_claims
  WHERE run_id = p_run_id AND claim_token = p_claim_token AND lease_until > now();
  IF NOT FOUND THEN RETURN NULL; END IF;

  IF p_outcome = 'confirmed' THEN
    v_state := 'confirmed'; v_event := 'submission_confirmed';
  ELSIF v_run.recovery_count >= 2 THEN
    v_state := 'unconfirmed'; v_event := 'submission_recovery_exhausted';
  END IF;

  UPDATE public.gh_assistant_runs SET state = v_state, version = version + 1, updated_at = now()
  WHERE id = p_run_id AND owner_id = p_owner_id AND version = p_expected_version AND state = 'submitting'
  RETURNING * INTO v_run;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF v_state <> 'submitting' OR p_outcome <> 'uncertain' THEN
    UPDATE public.gh_assistant_submission_recovery_claims
    SET claim_token = NULL, lease_until = NULL
    WHERE run_id = p_run_id AND claim_token = p_claim_token;
  END IF;
  INSERT INTO public.gh_assistant_run_events (run_id, actor_id, event_type, payload)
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
