/**
 * @fileoverview Authentication middleware for Greenhouse Automation REST API.
 *
 * Validates Supabase JWT access tokens passed via Authorization Bearer header.
 * Rejects unauthorized requests with 401 or 403 status.
 */

import { Request, Response, NextFunction } from 'express';
import { getDbClient, isSupabaseConfigured } from '../../db/client.js';
import { resolveEffectiveAppRole } from '../routes/auth.js';
import { verifyUserJwt } from '../services/nativeAuthService.js';
import { config } from '../../config/env.js';

export interface AuthenticatedRequest extends Request {
  user?: any;
}

/**
 * Express middleware to require a valid JWT or Supabase Auth Bearer token.
 */
export async function requireAuth(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  const isSandbox = process.env.SANDBOX === 'true' || process.env.SANDBOX === '1';

  if (process.env.NODE_ENV === 'production' && (isSandbox || !isSupabaseConfigured())) {
    res.status(503).json({ error: 'Authentication unavailable: production auth is not configured.' });
    return;
  }

  // Sandbox auto-login bypass
  if (isSandbox) {
    req.user = {
      email: 'yaswanthnaiduyalla@applywizz.ai',
      role: 'dev',
    };
    next();
    return;
  }

  // Offline mode is only an auth bypass outside production. Synthetic identities are test-only.
  if (
    process.env.NODE_ENV === 'test' ||
    (process.env.NODE_ENV !== 'production' && !isSupabaseConfigured())
  ) {
    if (process.env.NODE_ENV === 'test' && req.headers['x-user-email']) {
      const email = String(req.headers['x-user-email']);
      const testRole = req.headers['x-user-role'];
      req.user = {
        email,
        role: resolveEffectiveAppRole(
          email,
          typeof testRole === 'string' ? testRole : undefined
        ),
      };
    }
    next();
    return;
  }

  const authHeader = req.headers.authorization;
  let token: string | undefined;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    token = authHeader.split(' ')[1];
  } else if (typeof req.query.token === 'string' && req.query.token.trim().length > 0) {
    token = req.query.token.trim();
    req.headers.authorization = `Bearer ${token}`;
  }

  if (!token || token.trim().length === 0) {
    res.status(401).json({ error: 'Unauthorized: Missing or invalid Authorization header.' });
    return;
  }

  try {
    // 1. First try native JWT verification (fast, in-memory)
    const nativeDecoded = verifyUserJwt(token, config.JWT_SECRET);
    if (nativeDecoded) {
      req.user = {
        id: nativeDecoded.id,
        email: nativeDecoded.email,
        role: resolveEffectiveAppRole(nativeDecoded.email, nativeDecoded.role),
      };
      next();
      return;
    }

    // 2. Fallback to Supabase auth if configured and JWT verification did not match
    if (isSupabaseConfigured() && config.SUPABASE_URL && config.SUPABASE_SERVICE_ROLE_KEY) {
      const supabase = getDbClient();
      if ((supabase as any)?.auth?.getUser) {
        const { data, error } = await supabase.auth.getUser(token);
        if (!error && data?.user) {
          const appMeta = data.user.app_metadata as Record<string, unknown> | undefined;
          const jwtRole = appMeta?.role ?? (data.user as { role?: unknown }).role;
          req.user = {
            ...data.user,
            role: resolveEffectiveAppRole(data.user.email, jwtRole),
          };
          next();
          return;
        }
      }
    }

    res.status(401).json({ error: 'Unauthorized: Invalid or expired session token.' });
  } catch (err: any) {
    res.status(401).json({ error: `Unauthorized: ${err.message}` });
  }
}
