/**
 * Resolves the signed-in CA email from the authenticated request (Supabase JWT user).
 */
import type { Request } from 'express';

/** Canonical ApplyWizz CA work-history API base (includes /api/ca/work-history). */
export const WORK_HISTORY_API_BASE_URL =
  'https://applywizz-ca-management.vercel.app/api/ca/work-history';

export function getAuthenticatedCaEmail(req: Request): string | null {
  const user = (req as { user?: { email?: string; user_metadata?: { email?: string } } }).user;
  const testEmail = process.env.NODE_ENV === 'test' ? req.headers?.['x-user-email'] : undefined;
  const email = (user?.email || user?.user_metadata?.email || testEmail || '')
    .toString()
    .trim()
    .toLowerCase();
  return email.length > 0 ? email : null;
}
