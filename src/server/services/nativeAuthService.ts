/**
 * @fileoverview Native Authentication Service for Greenhouse Automation.
 *
 * Implements:
 * - Microsoft Authenticator (TOTP) generation, verification, and QR code rendering.
 * - Standard JSON Web Token (JWT) session issuance and verification.
 * - Role-based session lifetimes: 8 hours for operators, 7 days for staff.
 */

import { createRequire } from 'module';
import jwt from 'jsonwebtoken';
import QRCode from 'qrcode';
import { AppRole, sessionTtlForRole } from '../routes/auth.js';

const require = createRequire(import.meta.url);
const { generateSecret, verifySync, generateURI } = require('otplib');

export interface TotpEnrollment {
  secret: string;
  uri: string;
  qrCode: string;
}

export interface UserSessionPayload {
  token: string;
  expiresIn: number;
  sessionTtlSeconds: number;
  sessionLoginAt: number;
}

export interface DecodedUserJwt {
  id: string;
  email: string;
  role: AppRole;
  iat?: number;
  exp?: number;
}

/**
 * Validates a 6-digit TOTP code against a Base32 secret with 1-step clock tolerance.
 */
export function verifyTotp(token: string, secret: string): boolean {
  if (!token || !secret) return false;
  const cleanToken = token.trim().replace(/\D/g, '');
  if (cleanToken.length !== 6) return false;

  try {
    const res = verifySync({
      token: cleanToken,
      secret: secret.trim(),
      window: [1, 1], // allow 1 step before and after (±30s)
    });
    return Boolean(res && (res.valid === true || res === true));
  } catch {
    return false;
  }
}

/**
 * Generates a new TOTP Base32 secret, otpauth URI, and high-contrast PNG QR code.
 */
export async function generateTotpEnrollment(
  email: string,
  issuer = 'ApplyWizz Greenhouse'
): Promise<TotpEnrollment> {
  const secret = generateSecret();
  const uri = generateURI({
    label: email.trim().toLowerCase(),
    issuer,
    secret,
  });

  const qrCode = await QRCode.toDataURL(uri, {
    errorCorrectionLevel: 'M',
    margin: 4,
    width: 256,
    color: {
      dark: '#000000',
      light: '#ffffff',
    },
  });

  return { secret, uri, qrCode };
}

/**
 * Issues a standard signed JWT session token for an authenticated user.
 */
export function issueUserJwt(
  user: { id?: string; email: string; role: AppRole },
  jwtSecret: string,
  sessionLoginAt?: number
): UserSessionPayload {
  const loginAt = typeof sessionLoginAt === 'number' && sessionLoginAt > 0 ? sessionLoginAt : Date.now();
  const ttlSeconds = sessionTtlForRole(user.role);

  const payload: DecodedUserJwt = {
    id: user.id || user.email,
    email: user.email.trim().toLowerCase(),
    role: user.role,
  };

  const token = jwt.sign(
    {
      ...payload,
      sub: payload.id,
      app_metadata: { role: user.role },
      user_metadata: { email: payload.email },
    },
    jwtSecret,
    {
      expiresIn: ttlSeconds,
    }
  );

  return {
    token,
    expiresIn: ttlSeconds,
    sessionTtlSeconds: ttlSeconds,
    sessionLoginAt: loginAt,
  };
}

/**
 * Verifies a JWT session token and extracts the authenticated user payload.
 */
export function verifyUserJwt(token: string, jwtSecret: string): DecodedUserJwt | null {
  if (!token || !jwtSecret) return null;

  try {
    const decoded = jwt.verify(token, jwtSecret) as any;
    if (!decoded || typeof decoded !== 'object') return null;

    const email = decoded.email || decoded.user_metadata?.email || '';
    const role = decoded.role || decoded.app_metadata?.role || 'operator';
    const id = decoded.id || decoded.sub || email;

    return {
      id,
      email,
      role,
      iat: decoded.iat,
      exp: decoded.exp,
    };
  } catch {
    return null;
  }
}
