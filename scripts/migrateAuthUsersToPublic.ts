/**
 * @fileoverview Migration script to export existing users and active Microsoft Authenticator
 * TOTP secrets from Supabase (auth.users + auth.mfa_factors) into public.gh_users.
 */

export interface AuthUserRecord {
  id: string;
  email: string;
  raw_user_meta_data?: Record<string, any>;
  raw_app_meta_data?: Record<string, any>;
  last_sign_in_at?: string | null;
}

export interface MfaFactorRecord {
  factor_type: string;
  status: string;
  secret: string;
  created_at?: string;
}

export interface GhUserMigrationRow {
  id: string;
  email: string;
  name: string;
  role: string;
  totp_secret: string | null;
  totp_verified: boolean;
  totp_enrolled_at: string | null;
  last_sign_in_at: string | null;
}

export function buildUserMigrationRow(
  user: AuthUserRecord,
  factor: MfaFactorRecord | null | undefined
): GhUserMigrationRow {
  const normalizedEmail = (user.email || '').trim().toLowerCase();
  const name =
    user.raw_user_meta_data?.full_name ||
    user.raw_user_meta_data?.name ||
    normalizedEmail.split('@')[0] ||
    'Unknown';

  const role = user.raw_app_meta_data?.role || 'operator';
  const hasVerifiedTotp = factor?.factor_type === 'totp' && factor?.status === 'verified';

  return {
    id: user.id,
    email: normalizedEmail,
    name,
    role,
    totp_secret: hasVerifiedTotp ? factor.secret : null,
    totp_verified: Boolean(hasVerifiedTotp),
    totp_enrolled_at: hasVerifiedTotp ? factor.created_at || new Date().toISOString() : null,
    last_sign_in_at: user.last_sign_in_at || null,
  };
}
