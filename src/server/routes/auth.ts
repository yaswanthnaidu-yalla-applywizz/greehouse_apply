/**
 * @fileoverview Express Router for User Authentication (Sign In & Sign Up).
 *
 * Endpoints:
 * - POST /api/auth/verify-email: Checks email against authorized API and Supabase Auth.
 * - POST /api/auth/register: Registers new user in Supabase Auth if authorized.
 * - POST /api/auth/login: Authenticates user credentials via Supabase Auth.
 * - POST /api/auth/logout: Records sign-out (server log only; token cleared client-side).
 * - GET  /api/auth/me: Validates access token and returns user info.
 */

import { Router, Request, Response } from 'express';
import { getDbClient, isSupabaseConfigured } from '../../db/client.js';
import { config } from '../../config/env.js';
import { sendOtpEmail } from '../../services/azureEmail.js';
import { checkOtpCooldown, generateAndStoreOtp, verifyStoredOtp } from '../../services/otpStore.js';
import { distinctApplywizzIdsForOperatorEmails } from '../managerTeamScope.js';
import { createLogger } from '../../utils/logger.js';
import { insertAuditEvent } from '../../db/events.js';
import { syncDashboardUserAfterSignIn } from '../../services/operatorManagerMapping.js';
import { getDashboardUserByEmail } from '../../db/users.js';
import { findAuthUserByEmail } from '../authUserLookup.js';
import { normalizeAppRole } from './requireRole.js';
import {
  verifyTotp,
  generateTotpEnrollment,
  issueUserJwt,
  verifyUserJwt,
} from '../services/nativeAuthService.js';

const log = createLogger('Auth');

export const authRouter = Router();

const AUTHORIZED_EMAILS_API = config.AUTHORIZED_EMAILS_API || 'https://applywizz-ca-management.vercel.app/api/ca/emails';

export type AppRole = 'dev' | 'admin' | 'manager' | 'operator';

/** Privileged emails → role (keys stored lowercase; lookup always normalizes email first). */
const ROLE_BY_EMAIL: Record<string, Exclude<AppRole, 'operator'>> = {
  'yaswanthnaiduyalla@applywizz.ai': 'dev',
  'vivek@applywizz.ai': 'dev',
  'ramakrishna@applywizz.ai': 'admin',
  'anushabandreddy@applywizz.ai': 'admin',
  'balaji@applywizz.ai': 'manager',
  'ramakrishnaa.tejavath@applywizz.ai': 'manager',
};

/** Privileged emails that may sign up without the CA emails API. */
export const ALWAYS_ALLOWED_EMAILS = Object.keys(ROLE_BY_EMAIL);

export function normalizeAuthEmail(email?: string | null): string {
  return (email || '').trim().toLowerCase();
}

export function emailFromUserOrEmail(userOrEmail?: any): string {
  if (!userOrEmail) return '';
  if (typeof userOrEmail === 'string') return normalizeAuthEmail(userOrEmail);
  return normalizeAuthEmail(
    userOrEmail.email || userOrEmail.user_metadata?.email || ''
  );
}

/** Hardcoded privileged email map (break-glass override). */
export function resolveRoleFromEmail(email?: string | null): AppRole {
  const normalized = normalizeAuthEmail(email);
  if (!normalized) return 'operator';
  return ROLE_BY_EMAIL[normalized] || 'operator';
}

export function resolveRole(userOrEmail?: any): AppRole {
  return resolveRoleFromEmail(emailFromUserOrEmail(userOrEmail));
}

export function attachResolvedRole<T extends Record<string, any>>(
  user: T,
  email?: string | null,
  roleOverride?: AppRole
): T & { role: AppRole } {
  const role =
    roleOverride ??
    resolveEffectiveAppRole(email || emailFromUserOrEmail(user), (user as { role?: unknown }).role);
  return { ...user, role };
}

/** Request-time role: email map override, then JWT claim, else operator. */
export function resolveEffectiveAppRole(email?: string | null, jwtRole?: unknown): AppRole {
  const normalized = normalizeAuthEmail(email);
  if (normalized && ROLE_BY_EMAIL[normalized]) {
    return ROLE_BY_EMAIL[normalized];
  }
  const fromJwt = normalizeAppRole(jwtRole);
  if (fromJwt) return fromJwt;
  return 'operator';
}

/** Sign-in role precedence (map → users.role → operator). Pure helper for tests. */
export function resolveSignInRoleFromSources(
  normalizedEmail: string,
  dbRoleRaw: string | null | undefined
): AppRole {
  const mapped = ROLE_BY_EMAIL[normalizedEmail];
  if (mapped) return mapped;
  const dbRole = normalizeAppRole(dbRoleRaw);
  if (dbRole) return dbRole;
  return 'operator';
}

export function homePathForRole(role: AppRole): string {
  if (role === 'dev') return '/dev';
  if (role === 'admin') return '/admin';
  if (role === 'manager') return '/manager';
  return '/';
}

export function emailsForRole(role: Exclude<AppRole, 'operator'>): string[] {
  return Object.entries(ROLE_BY_EMAIL)
    .filter(([, mapped]) => mapped === role)
    .map(([email]) => email);
}

/** Session lifetimes: 8 hours for operators (hard cap); 7 days for staff (dev, admin, manager). */
export const OPERATOR_SESSION_TTL_SECONDS = 8 * 60 * 60; // 28,800s
export const STAFF_SESSION_TTL_SECONDS = 7 * 24 * 60 * 60; // 604,800s
export const SESSION_TTL_SECONDS = OPERATOR_SESSION_TTL_SECONDS; // Backwards compatibility alias

export function sessionTtlForRole(role?: AppRole | string | null): number {
  const normalized = normalizeAppRole(role);
  if (normalized === 'dev' || normalized === 'admin' || normalized === 'manager') {
    return STAFF_SESSION_TTL_SECONDS;
  }
  return OPERATOR_SESSION_TTL_SECONDS;
}

export function tokensFromAuthPayload(
  payload: {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    session?: { access_token?: string; refresh_token?: string; expires_in?: number };
  } | null | undefined,
  fallbackAccess?: string,
  role?: AppRole | string | null,
  sessionLoginAt?: number,
): {
  token: string;
  refreshToken: string | null;
  expiresIn: number;
  sessionTtlSeconds: number;
  sessionLoginAt: number;
} {
  const nested = payload?.session;
  const loginAt = typeof sessionLoginAt === 'number' && sessionLoginAt > 0 ? sessionLoginAt : Date.now();
  return {
    token: nested?.access_token || payload?.access_token || fallbackAccess || '',
    refreshToken: nested?.refresh_token || payload?.refresh_token || null,
    expiresIn: nested?.expires_in || payload?.expires_in || 3600,
    sessionTtlSeconds: sessionTtlForRole(role),
    sessionLoginAt: loginAt,
  };
}

/** Org-wide operator access (ingest, hydrate, no CA filter). Missing email is never admin. */
export function isUserAdmin(userOrEmail?: any): boolean {
  const email = emailFromUserOrEmail(userOrEmail);
  if (!email) return false;
  const role = resolveRoleFromEmail(email);
  return role === 'dev' || role === 'admin';
}

/** Manager dashboard: managers and dev only. Missing email is never a manager. */
export function canAccessManagerDashboard(userOrEmail?: any): boolean {
  const email = emailFromUserOrEmail(userOrEmail);
  if (!email) return false;
  const role = resolveRoleFromEmail(email);
  return role === 'dev' || role === 'manager';
}

/** After JWT/session is issued — confirms role map (lowercase email). */
export function logAuthRoleResolved(email: string, role: AppRole): void {
  const normalized = normalizeAuthEmail(email);
  if (!normalized) return;
  log.info(`[Auth] ✅ ${normalized} resolved as ${role}`);
}

/** Deprecated: Work history on sign-in is disabled; operator candidates are scoped directly from PostgreSQL. */
export function shouldFetchOperatorWorkHistoryOnSignIn(_role: AppRole): boolean {
  return false;
}

/** Resolve role at sign-in (map → users.role → operator). */
export async function resolveSignInRoleForEmail(
  email: string
): Promise<{ normalizedEmail: string; role: AppRole }> {
  const normalizedEmail = normalizeAuthEmail(email);
  const mapped = ROLE_BY_EMAIL[normalizedEmail];
  if (mapped) {
    return { normalizedEmail, role: mapped };
  }
  const row = await getDashboardUserByEmail(normalizedEmail);
  const role = resolveSignInRoleFromSources(normalizedEmail, row?.role);
  return { normalizedEmail, role };
}

async function finalizeSuccessfulSignIn(input: {
  normalizedEmail: string;
  role: AppRole;
  userId: string;
  authUser: { email?: string | null; user_metadata?: Record<string, unknown> | null };
}): Promise<{ allowedCandidateIds: string[]; workHistoryUnreachable: boolean }> {
  let allowedCandidateIds: string[] = [];
  const workHistoryUnreachable = false;

  if (input.role === 'operator') {
    allowedCandidateIds = await distinctApplywizzIdsForOperatorEmails([input.normalizedEmail]);
  }

  log.info(
    `[Auth] finalizeSuccessfulSignIn — email: ${input.normalizedEmail}, role: ${input.role}, workHistoryFetched: ${shouldFetchOperatorWorkHistoryOnSignIn(input.role)}`
  );

  // upsertDashboardUserOnSignIn runs inside syncDashboardUserAfterSignIn (users table).
  await syncDashboardUserAfterSignIn({
    email: input.normalizedEmail,
    role: input.role,
    authUser: input.authUser,
  });

  await persistRoleClaim(input.userId, input.role);
  void insertAuditEvent({
    actorEmail: input.normalizedEmail,
    actorRole: input.role,
    action: 'login',
    targetType: 'user',
    targetId: input.userId,
  });

  return { allowedCandidateIds, workHistoryUnreachable };
}

/** One-line logout audit log (call from POST /api/auth/logout). */
export function logAuthLogout(email: string): void {
  const normalized = normalizeAuthEmail(email);
  if (!normalized) return;
  log.info(`[Auth] 👋 ${normalized} logged out`);
}

async function persistRoleClaim(userId: string | undefined, role: AppRole): Promise<void> {
  if (!userId) return;
  try {
    const supabase = getDbClient();
    const { error } = await supabase.auth.admin.updateUserById(userId, {
      app_metadata: { role },
    });
    if (error) {
      log.warn(`[Auth] Could not embed role claim: ${error.message}`);
    }
  } catch (err: any) {
    log.warn(`[Auth] Could not embed role claim: ${err?.message}`);
  }
}

/**
 * Checks whether an email is permitted to register.
 * Returns true if the email is in the role map, ALLOWED_SIGNUP_EMAILS env variable,
 * or returned by the CA management authorized emails API.
 */
export function isEmailAuthorized(email: string, authorizedList: string[]): boolean {
  const normalized = normalizeAuthEmail(email);
  if (resolveRoleFromEmail(normalized) !== 'operator') {
    return true;
  }
  const envAllowed = (config.ALLOWED_SIGNUP_EMAILS || '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  if (envAllowed.includes(normalized)) {
    return true;
  }
  return authorizedList.includes(normalized);
}

/** Signup authorization when CA list may be skipped for existing dashboard users. */
export function isEmailAuthorizedForSignupSync(
  normalizedEmail: string,
  authorizedList: string[],
  hasDashboardUserRow: boolean
): boolean {
  if (resolveRoleFromEmail(normalizedEmail) !== 'operator') {
    return true;
  }
  if (hasDashboardUserRow) {
    return true;
  }
  return isEmailAuthorized(normalizedEmail, authorizedList);
}

export async function isEmailAuthorizedForSignup(
  email: string,
  authorizedList: string[]
): Promise<boolean> {
  const normalized = normalizeAuthEmail(email);
  const row = await getDashboardUserByEmail(normalized);
  return isEmailAuthorizedForSignupSync(normalized, authorizedList, Boolean(row));
}

/**
 * Helper to fetch and extract authorized emails from the management API.
 */
async function fetchAuthorizedEmails(): Promise<string[]> {
  const endpoint = config.AUTHORIZED_EMAILS_API || AUTHORIZED_EMAILS_API;
  try {
    const res = await fetch(endpoint);
    if (!res.ok) {
      throw new Error(`Failed to fetch authorized emails: HTTP ${res.status}`);
    }
    const data: any = await res.json();

    const emails: string[] = [];
    if (Array.isArray(data)) {
      for (const item of data) {
        if (typeof item === 'string') emails.push(item);
        else if (item && typeof item.email === 'string') emails.push(item.email);
      }
    } else if (data && Array.isArray(data.users)) {
      for (const u of data.users) {
        if (u && typeof u.email === 'string') emails.push(u.email);
      }
    } else if (data && Array.isArray(data.emails)) {
      for (const e of data.emails) {
        if (typeof e === 'string') emails.push(e);
      }
    }

    return emails.map((e) => e.trim().toLowerCase());
  } catch (err: any) {
    log.error(`[Auth] Error fetching authorized emails:`, err.message);
    throw err;
  }
}

/**
 * POST /api/auth/verify-email
 * Checks if the email is present in the authorized API and not already in Supabase Auth.
 */
authRouter.post('/verify-email', async (req: Request, res: Response): Promise<void> => {
  const { email } = req.body;
  if (!email || typeof email !== 'string' || !email.includes('@')) {
    res.status(400).json({ error: 'A valid email address is required.' });
    return;
  }

  const normalizedEmail = normalizeAuthEmail(email);

  try {
    if (!isSupabaseConfigured()) {
      res.status(500).json({ error: 'Supabase is not configured on the server.' });
      return;
    }

    // 1. Fetch authorized list and check authorization
    let authorizedEmails: string[] = [];
    try {
      authorizedEmails = await fetchAuthorizedEmails();
    } catch (apiErr: any) {
      log.warn(`[Auth] ⚠️ CA Emails API query failed: ${apiErr.message}`);
    }

    const isAuthorized = await isEmailAuthorizedForSignup(normalizedEmail, authorizedEmails);

    if (!isAuthorized) {
      res.status(403).json({ error: 'Email not authorized to sign up.' });
      return;
    }

    const supabase = getDbClient();
    const { user: existingUser, error: lookupError } = await findAuthUserByEmail(normalizedEmail);
    if (lookupError) {
      log.error('[Auth] Failed to check existing auth users:', lookupError.message);
      res.status(500).json({ error: 'Failed to verify existing accounts.' });
      return;
    }

    if (existingUser) {
      const factorsRes = await (supabase.auth.admin as any)._listFactors({ userId: existingUser.id });
      const factors = factorsRes?.data?.factors || [];
      const hasVerifiedTotp = factors.some(
        (f: any) => f.factor_type === 'totp' && f.status === 'verified'
      );
      if (hasVerifiedTotp) {
        res.status(409).json({ error: 'Account already exists, please sign in.' });
        return;
      }
    }

    res.json({
      allowed: true,
      email: normalizedEmail,
      message: 'Email authorized.',
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Verification failed.' });
  }
});

/**
 * POST /api/auth/send-signup-otp
 * Verifies email authorization and dispatches a 6-digit OTP email via Azure / M365.
 */
authRouter.post('/send-signup-otp', async (req: Request, res: Response): Promise<void> => {
  const { email } = req.body;
  if (!email || typeof email !== 'string' || !email.includes('@')) {
    res.status(400).json({ error: 'A valid email address is required.' });
    return;
  }

  const normalizedEmail = normalizeAuthEmail(email);

  try {
    if (!isSupabaseConfigured()) {
      res.status(500).json({ error: 'Supabase is not configured on the server.' });
      return;
    }

    // 1. Verify authorization against ApplyWizz Management API & allowlist
    let authorizedEmails: string[] = [];
    try {
      authorizedEmails = await fetchAuthorizedEmails();
    } catch (apiErr: any) {
      log.warn(`[Auth] ⚠️ CA Emails API query failed: ${apiErr.message}`);
    }

    if (!(await isEmailAuthorizedForSignup(normalizedEmail, authorizedEmails))) {
      res.status(403).json({ error: 'Email not authorized to sign up.' });
      return;
    }

    const supabase = getDbClient();
    const { user: existingUser, error: lookupError } = await findAuthUserByEmail(normalizedEmail);
    if (lookupError) {
      log.error('[Auth] Failed to check existing accounts:', lookupError.message);
      res.status(500).json({ error: 'Failed to verify existing accounts.' });
      return;
    }

    if (existingUser) {
      const factorsRes = await (supabase.auth.admin as any)._listFactors({ userId: existingUser.id });
      const factors = factorsRes?.data?.factors || [];
      const hasVerifiedTotp = factors.some(
        (f: any) => f.factor_type === 'totp' && f.status === 'verified'
      );
      if (hasVerifiedTotp) {
        res.status(409).json({ error: 'Account already exists, please sign in.' });
        return;
      }
      log.info(`[Auth] User ${normalizedEmail} has unverified MFA setup. Permitting signup OTP to complete enrollment.`);
    }

    // 3. Check rate-limit cooldown
    const cooldown = checkOtpCooldown(normalizedEmail);
    if (!cooldown.allowed) {
      res.status(429).json({
        error: `Please wait ${cooldown.waitSeconds} seconds before requesting a new code.`,
        waitSeconds: cooldown.waitSeconds,
      });
      return;
    }

    // 4. Generate & store OTP
    const otp = generateAndStoreOtp(normalizedEmail);

    // 5. Send OTP email via Azure / Microsoft 365
    const emailResult = await sendOtpEmail({
      to: normalizedEmail,
      otp,
    });

    if (!emailResult.success) {
      res.status(500).json({ error: emailResult.error || 'Failed to dispatch verification email.' });
      return;
    }

    res.json({
      success: true,
      email: normalizedEmail,
      message: `Verification code sent to ${normalizedEmail}.`,
    });
  } catch (err: any) {
    log.error('[Auth] Error sending signup OTP:', err.message);
    res.status(500).json({ error: err.message || 'Failed to send verification code.' });
  }
});

/**
 * POST /api/auth/verify-signup-otp
 * Verifies the 6-digit email OTP and initializes Microsoft Authenticator TOTP setup.
 */
authRouter.post('/verify-signup-otp', async (req: Request, res: Response): Promise<void> => {
  const { email, otp } = req.body;
  if (!email || !otp) {
    res.status(400).json({ error: 'Email and verification code are required.' });
    return;
  }

  const normalizedEmail = normalizeAuthEmail(email);

  try {
    if (!isSupabaseConfigured()) {
      res.status(500).json({ error: 'Database is not configured on the server.' });
      return;
    }

    // 1. Verify OTP
    const otpResult = verifyStoredOtp(normalizedEmail, String(otp));
    if (!otpResult.valid) {
      res.status(400).json({ error: otpResult.error || 'Invalid verification code.' });
      return;
    }

    const { secret, uri, qrCode } = await generateTotpEnrollment(normalizedEmail);

    const supabase = getDbClient();
    const existing = await getDashboardUserByEmail(normalizedEmail);
    const userId = (existing as any)?.id || crypto.randomUUID();

    await supabase.from('gh_users').upsert(
      {
        id: userId,
        email: normalizedEmail,
        name: existing?.name || normalizedEmail.split('@')[0],
        role: existing?.role || resolveRoleFromEmail(normalizedEmail),
        totp_secret: secret,
        totp_verified: false,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'email' }
    );

    void insertAuditEvent({
      actorEmail: normalizedEmail,
      actorRole: resolveRoleFromEmail(normalizedEmail),
      action: 'signup',
      targetType: 'user',
      targetId: userId,
    });

    const tempSession = issueUserJwt(
      { id: userId, email: normalizedEmail, role: 'operator' },
      config.JWT_SECRET
    );

    res.json({
      success: true,
      email: normalizedEmail,
      tempToken: tempSession.token,
      factorId: 'totp',
      qrCode,
      secret,
      uri,
      user: { id: userId, email: normalizedEmail },
    });
  } catch (err: any) {
    log.error('[Auth] verify-signup-otp error:', err.message);
    res.status(500).json({ error: err.message || 'Verification failed.' });
  }
});

/**
 * POST /api/auth/login
 * Passwordless Sign-In using Microsoft Authenticator (TOTP).
 */
authRouter.post('/login', async (req: Request, res: Response): Promise<void> => {
  const { email, code } = req.body;

  if (!email || typeof email !== 'string' || !email.includes('@')) {
    res.status(400).json({ error: 'A valid email address is required.' });
    return;
  }

  const normalizedEmail = normalizeAuthEmail(email);

  try {
    if (!isSupabaseConfigured()) {
      res.status(500).json({ error: 'Database is not configured on the server.' });
      return;
    }

    const supabase = getDbClient();

    // 1. Look up user in gh_users
    const { data: user, error: lookupError } = await supabase
      .from('gh_users')
      .select('*')
      .eq('email', normalizedEmail)
      .maybeSingle();

    if (lookupError) {
      res.status(500).json({ error: 'Failed to query user records.' });
      return;
    }

    if (!user) {
      res.status(404).json({ error: 'Account not found. Please sign up.' });
      return;
    }

    // 2. Query user's enrolled MFA factors
    if (!user.totp_secret || !user.totp_verified) {
      res.status(403).json({
        error: 'Microsoft Authenticator is not configured for this account. Please sign up to link your authenticator.',
      });
      return;
    }

    // 3. If code not provided yet, return MFA challenge indicator
    if (!code || typeof code !== 'string' || code.trim().length === 0) {
      res.json({
        mfaRequired: true,
        factorId: 'totp',
        user: {
          id: user.id || user.email,
          email: user.email,
        },
      });
      return;
    }

    // 4. Authenticate TOTP code
    const cleanCode = code.trim().replace(/\D/g, '');
    if (cleanCode.length !== 6) {
      res.status(400).json({ error: 'Please enter a valid 6-digit authenticator code.' });
      return;
    }

    const isValid = verifyTotp(cleanCode, user.totp_secret);
    if (!isValid) {
      res.status(401).json({
        error: 'Invalid authenticator code. Please check Microsoft Authenticator and try again.',
      });
      return;
    }

    const { normalizedEmail: signInEmail, role } = await resolveSignInRoleForEmail(normalizedEmail);
    logAuthRoleResolved(signInEmail, role);
    const isAdmin = role === 'dev' || role === 'admin';

    // Update last sign in
    await supabase.from('gh_users').update({
      last_sign_in_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    }).eq('email', normalizedEmail);

    const userId = user.id || user.email;
    const { allowedCandidateIds, workHistoryUnreachable } = await finalizeSuccessfulSignIn({
      normalizedEmail: signInEmail,
      role,
      userId,
      authUser: user,
    });

    const session = issueUserJwt({ id: userId, email: signInEmail, role }, config.JWT_SECRET);

    res.json({
      success: true,
      token: session.token,
      refreshToken: session.token,
      expiresIn: session.expiresIn,
      sessionTtlSeconds: session.sessionTtlSeconds,
      sessionLoginAt: session.sessionLoginAt,
      user: { id: userId, email: signInEmail, role },
      role,
      homePath: homePathForRole(role),
      allowedCandidateIds,
      workHistoryUnreachable,
      isAdmin,
    });
  } catch (err: any) {
    log.error('[Auth] Login error:', err.message);
    res.status(500).json({ error: err.message || 'Sign in failed.' });
  }
});

/**
 * POST /api/auth/mfa/enroll
 * Starts Microsoft Authenticator / TOTP enrollment for the authenticated user.
 */
authRouter.post('/mfa/enroll', async (req: Request, res: Response): Promise<void> => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Missing Authorization header.' });
    return;
  }

  const token = authHeader.split(' ')[1];
  const decoded = verifyUserJwt(token, config.JWT_SECRET);
  if (!decoded) {
    res.status(401).json({ error: 'Unauthorized: Invalid session token.' });
    return;
  }

  try {
    const { secret, uri, qrCode } = await generateTotpEnrollment(decoded.email);

    const supabase = getDbClient();
    await supabase.from('gh_users').update({
      totp_secret: secret,
      totp_verified: false,
      updated_at: new Date().toISOString(),
    }).eq('email', decoded.email);

    res.json({
      success: true,
      factorId: 'totp',
      qrCode,
      secret,
      uri,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'MFA enrollment failed.' });
  }
});

/**
 * POST /api/auth/mfa/verify
 * Verifies TOTP code from Microsoft Authenticator to complete setup or sign in.
 */
authRouter.post('/mfa/verify', async (req: Request, res: Response): Promise<void> => {
  const authHeader = req.headers.authorization;
  const { code } = req.body;

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Missing Authorization header.' });
    return;
  }

  const token = authHeader.split(' ')[1];
  const decoded = verifyUserJwt(token, config.JWT_SECRET);
  if (!decoded) {
    res.status(401).json({ error: 'Invalid or expired setup token.' });
    return;
  }

  const cleanCode = String(code || '').trim().replace(/\D/g, '');
  if (cleanCode.length !== 6) {
    res.status(400).json({ error: 'Please enter a valid 6-digit authenticator code.' });
    return;
  }

  try {
    const supabase = getDbClient();
    const { data: user } = await supabase
      .from('gh_users')
      .select('*')
      .eq('email', decoded.email)
      .maybeSingle();

    if (!user || !user.totp_secret) {
      res.status(400).json({ error: 'MFA enrollment not initialized. Please request signup code again.' });
      return;
    }

    const isValid = verifyTotp(cleanCode, user.totp_secret);
    if (!isValid) {
      res.status(401).json({ error: 'Invalid authenticator code. Please check your app.' });
      return;
    }

    await supabase.from('gh_users').update({
      totp_verified: true,
      totp_enrolled_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    }).eq('email', decoded.email);

    const { normalizedEmail: userEmail, role } = await resolveSignInRoleForEmail(decoded.email);
    logAuthRoleResolved(userEmail, role);
    const isAdmin = role === 'dev' || role === 'admin';

    const userId = user.id || user.email;
    const { allowedCandidateIds, workHistoryUnreachable } = await finalizeSuccessfulSignIn({
      normalizedEmail: userEmail,
      role,
      userId,
      authUser: user,
    });

    const session = issueUserJwt({ id: userId, email: userEmail, role }, config.JWT_SECRET);

    res.json({
      success: true,
      token: session.token,
      refreshToken: session.token,
      expiresIn: session.expiresIn,
      sessionTtlSeconds: session.sessionTtlSeconds,
      sessionLoginAt: session.sessionLoginAt,
      user: { id: userId, email: userEmail, role },
      role,
      homePath: homePathForRole(role),
      allowedCandidateIds,
      workHistoryUnreachable,
      isAdmin,
    });
  } catch (err: any) {
    log.error('[Auth] MFA verify error:', err.message);
    res.status(500).json({ error: err.message || 'MFA verification failed.' });
  }
});

/**
 * POST /api/auth/refresh
 * Rotates a session token into a fresh JWT.
 */
authRouter.post('/refresh', async (req: Request, res: Response): Promise<void> => {
  const token =
    (typeof req.body?.refreshToken === 'string' && req.body.refreshToken.trim()) ||
    (typeof req.body?.refresh_token === 'string' && req.body.refresh_token.trim()) ||
    '';

  const rawLoginAt = req.body?.sessionLoginAt ?? req.body?.session_login_at;
  const sessionLoginAt = typeof rawLoginAt === 'number' ? rawLoginAt : Number(rawLoginAt) || 0;

  if (!token) {
    res.status(400).json({ error: 'refreshToken is required.' });
    return;
  }

  try {
    const decoded = verifyUserJwt(token, config.JWT_SECRET);
    if (!decoded) {
      res.status(401).json({ error: 'Unauthorized: Invalid or expired session token.' });
      return;
    }

    const role = resolveEffectiveAppRole(decoded.email, decoded.role);

    // Operator hard cap enforcement: 8 hours (28,800s) from login
    if (role === 'operator' && sessionLoginAt > 0) {
      const elapsedMs = Date.now() - sessionLoginAt;
      if (elapsedMs > OPERATOR_SESSION_TTL_SECONDS * 1000) {
        res.status(401).json({
          error: 'session_expired',
          message: 'Your session has expired. Please log in again.',
        });
        return;
      }
    }

    const session = issueUserJwt(
      { id: decoded.id, email: decoded.email, role },
      config.JWT_SECRET,
      sessionLoginAt
    );

    res.json({
      success: true,
      token: session.token,
      refreshToken: session.token,
      expiresIn: session.expiresIn,
      sessionTtlSeconds: session.sessionTtlSeconds,
      sessionLoginAt: session.sessionLoginAt,
      role,
    });
  } catch (err: any) {
    res.status(401).json({ error: err.message || 'Unauthorized: Invalid or expired session token.' });
  }
});

/**
 * POST /api/auth/logout
 * Client-side session clear; server records a single logout audit line.
 */
authRouter.post('/logout', async (req: Request, res: Response): Promise<void> => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Missing or invalid Authorization header.' });
    return;
  }

  const token = authHeader.split(' ')[1];

  try {
    const nativeDecoded = verifyUserJwt(token, config.JWT_SECRET);
    if (nativeDecoded?.email) {
      logAuthLogout(nativeDecoded.email);
      void insertAuditEvent({
        actorEmail: nativeDecoded.email,
        actorRole: resolveRoleFromEmail(nativeDecoded.email),
        action: 'logout',
        targetType: 'user',
        targetId: nativeDecoded.id,
      });
      res.json({ success: true });
      return;
    }

    if (!isSupabaseConfigured()) {
      res.json({ success: true });
      return;
    }

    const supabase = getDbClient();
    const { data, error } = (supabase as any)?.auth?.getUser
      ? await supabase.auth.getUser(token)
      : { data: null, error: null };

    if (!error && data?.user?.email) {
      logAuthLogout(data.user.email);
      void insertAuditEvent({
        actorEmail: data.user.email,
        actorRole: resolveRoleFromEmail(data.user.email),
        action: 'logout',
        targetType: 'user',
        targetId: data.user.id,
      });
    }

    res.json({ success: true });
  } catch {
    res.json({ success: true });
  }
});

/**
 * GET /api/auth/me
 * Validates session token and returns current user details.
 */
authRouter.get('/me', async (req: Request, res: Response): Promise<void> => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Missing or invalid Authorization header.' });
    return;
  }

  const token = authHeader.split(' ')[1];

  try {
    const nativeDecoded = verifyUserJwt(token, config.JWT_SECRET);
    if (nativeDecoded?.email) {
      const role = resolveEffectiveAppRole(nativeDecoded.email, nativeDecoded.role);
      res.json({
        valid: true,
        user: {
          id: nativeDecoded.id,
          email: nativeDecoded.email,
          role,
        },
        role,
        homePath: homePathForRole(role),
        isAdmin: role === 'dev' || role === 'admin',
        isManager: role === 'manager',
      });
      return;
    }

    if (!isSupabaseConfigured()) {
      res.status(500).json({ error: 'Authentication is not configured on the server.' });
      return;
    }

    const supabase = getDbClient();
    const { data, error } = (supabase as any)?.auth?.getUser
      ? await supabase.auth.getUser(token)
      : { data: null, error: new Error('Supabase auth not configured') };

    if (error || !data?.user) {
      res.status(401).json({ error: 'Invalid or expired session token.' });
      return;
    }

    const appMeta = data.user.app_metadata as Record<string, unknown> | undefined;
    const jwtRole = appMeta?.role ?? (data.user as { role?: unknown }).role;
    const role = resolveEffectiveAppRole(data.user.email, jwtRole);
    res.json({
      valid: true,
      user: {
        id: data.user.id,
        email: data.user.email,
        role,
      },
      role,
      homePath: homePathForRole(role),
      isAdmin: role === 'dev' || role === 'admin',
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Token verification failed.' });
  }
});
