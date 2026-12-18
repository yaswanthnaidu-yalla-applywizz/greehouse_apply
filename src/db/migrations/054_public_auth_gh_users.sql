-- ============================================================================
-- Migration 050: Add Authentication Columns to gh_users for AWS Public Auth
-- ============================================================================

ALTER TABLE public.gh_users 
  ADD COLUMN IF NOT EXISTS id UUID DEFAULT gen_random_uuid(),
  ADD COLUMN IF NOT EXISTS totp_secret TEXT,
  ADD COLUMN IF NOT EXISTS totp_verified BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS totp_enrolled_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_sign_in_at TIMESTAMPTZ;

CREATE UNIQUE INDEX IF NOT EXISTS idx_gh_users_email_lower ON public.gh_users (lower(email));
