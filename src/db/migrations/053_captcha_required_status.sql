-- Migration 053: add CAPTCHA_REQUIRED held status
ALTER TABLE gh_candidate_applications
  DROP CONSTRAINT IF EXISTS gh_candidate_applications_status_check;

ALTER TABLE gh_candidate_applications
  DROP CONSTRAINT IF EXISTS candidate_applications_status_check;

ALTER TABLE gh_candidate_applications
  ADD CONSTRAINT candidate_applications_status_check
  CHECK (status IN (
    'READY_FOR_REVIEW',
    'APPROVED',
    'DRY_RUN_COMPLETE',
    'QUEUED',
    'APPLYING',
    'APPLIED',
    'FAILED',
    'RETRY',
    'EXPIRED',
    'OTP_REQUIRED',
    'EMAIL_PROOF_PENDING',
    'SKIPPED',
    'FILTERED_OUT',
    'CAPTCHA_REQUIRED'
  ));
