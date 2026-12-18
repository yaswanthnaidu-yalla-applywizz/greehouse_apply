-- Record that the final ATS submit action may have reached the application.
-- Keep this distinct from submitted_at, which represents a confirmed submission.
ALTER TABLE gh_candidate_applications
  ADD COLUMN IF NOT EXISTS submission_intent_at TIMESTAMPTZ;

CREATE OR REPLACE FUNCTION prevent_resubmission_after_intent()
RETURNS TRIGGER AS $$
BEGIN
  IF OLD.submission_intent_at IS NOT NULL
     AND NEW.submission_intent_at IS NOT DISTINCT FROM OLD.submission_intent_at
     AND NEW.status IN ('QUEUED', 'RETRY') THEN
    RAISE EXCEPTION 'Application % has an unresolved submission intent and cannot be queued again', OLD.id;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_prevent_resubmission_after_intent ON gh_candidate_applications;
CREATE TRIGGER trg_prevent_resubmission_after_intent
  BEFORE UPDATE OF status ON gh_candidate_applications
  FOR EACH ROW
  EXECUTE FUNCTION prevent_resubmission_after_intent();
