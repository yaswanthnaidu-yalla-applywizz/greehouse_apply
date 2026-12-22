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

async function runMigration(): Promise<void> {
  await import('dotenv/config');
  const { Pool } = await import('pg');
  const sourceUrl = process.env.SUPABASE_DB_URL || process.env.DB2_URL;
  const targetUrl = process.env.DATABASE_URL || process.env.AWS_DB_URL;

  if (!sourceUrl) throw new Error('SUPABASE_DB_URL or DB2_URL is required');
  if (!targetUrl) throw new Error('DATABASE_URL or AWS_DB_URL is required');

  const sourcePool = new Pool({ connectionString: sourceUrl, ssl: { rejectUnauthorized: false } });
  const targetPool = new Pool({ connectionString: targetUrl, ssl: { rejectUnauthorized: false } });

  try {
    const usersRes = await sourcePool.query(
      `SELECT id, email, raw_user_meta_data, raw_app_meta_data, last_sign_in_at
       FROM auth.users
       WHERE email IS NOT NULL`
    );
    const factorsRes = await sourcePool.query(
      `SELECT user_id, factor_type, status, secret, created_at
       FROM auth.mfa_factors
       WHERE factor_type = 'totp' AND status = 'verified'
       ORDER BY created_at DESC`
    );

    const factorByUserId = new Map<string, MfaFactorRecord>();
    for (const f of factorsRes.rows) {
      if (!factorByUserId.has(f.user_id)) {
        factorByUserId.set(f.user_id, f);
      }
    }

    let upserted = 0;
    let withTotp = 0;
    for (const u of usersRes.rows) {
      const row = buildUserMigrationRow(u, factorByUserId.get(u.id));
      if (!row.email) continue;
      await targetPool.query(
        `INSERT INTO public.gh_users (id, email, name, role, totp_secret, totp_verified, totp_enrolled_at, last_sign_in_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (email) DO UPDATE SET
           id = COALESCE(EXCLUDED.id, public.gh_users.id),
           totp_secret = COALESCE(EXCLUDED.totp_secret, public.gh_users.totp_secret),
           totp_verified = (EXCLUDED.totp_verified OR public.gh_users.totp_verified),
           totp_enrolled_at = COALESCE(EXCLUDED.totp_enrolled_at, public.gh_users.totp_enrolled_at),
           last_sign_in_at = COALESCE(EXCLUDED.last_sign_in_at, public.gh_users.last_sign_in_at),
           updated_at = now()`,
        [row.id, row.email, row.name, row.role, row.totp_secret, row.totp_verified, row.totp_enrolled_at, row.last_sign_in_at]
      );
      upserted++;
      if (row.totp_verified) withTotp++;
    }
    console.log(`[MigrateAuth] Upserted ${upserted} users into public.gh_users (${withTotp} with verified TOTP).`);
  } finally {
    await sourcePool.end();
    await targetPool.end();
  }
}

const isEntrypoint = typeof process !== 'undefined' && process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop() || '');
if (isEntrypoint) {
  runMigration().catch((err) => {
    console.error('[MigrateAuth] Fatal error:', err);
    process.exit(1);
  });
}
