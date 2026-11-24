import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'module';
import {
  verifyTotp,
  generateTotpEnrollment,
  issueUserJwt,
  verifyUserJwt,
} from '../src/server/services/nativeAuthService.js';

const require = createRequire(import.meta.url);
const { generateSecret, generateSync } = require('otplib');

describe('Native Auth Service (TOTP and JWT)', () => {
  const TEST_JWT_SECRET = 'test-jwt-secret-with-sufficient-length-32-chars';

  it('should verify valid TOTP token against secret and reject invalid', () => {
    const secret = generateSecret();
    const validToken = generateSync({ secret });

    assert.equal(verifyTotp(validToken, secret), true, 'Valid token should verify');
    assert.equal(verifyTotp('000000', secret), false, 'Invalid token should fail');
    assert.equal(verifyTotp('', secret), false, 'Empty token should fail');
  });

  it('should generate TOTP enrollment with Base32 secret, URI, and QR code data URL', async () => {
    const result = await generateTotpEnrollment('user@applywizz.ai');
    assert.ok(result.secret.length >= 16, 'Secret should be generated');
    assert.ok(result.uri.startsWith('otpauth://totp/'), 'URI should be an otpauth URI');
    assert.ok(result.qrCode.startsWith('data:image/png;base64,'), 'QR code should be PNG data URI');
  });

  it('should issue and verify JWT with correct role and TTL', () => {
    const user = {
      id: '123e4567-e89b-12d3-a456-426614174000',
      email: 'operator@applywizz.ai',
      role: 'operator' as const,
    };

    const session = issueUserJwt(user, TEST_JWT_SECRET);
    assert.ok(typeof session.token === 'string', 'JWT token should be generated');
    assert.equal(session.sessionTtlSeconds, 8 * 3600, 'Operator TTL should be 8 hours');

    const decoded = verifyUserJwt(session.token, TEST_JWT_SECRET);
    assert.ok(decoded !== null, 'Decoded JWT should not be null');
    assert.equal(decoded.email, 'operator@applywizz.ai');
    assert.equal(decoded.role, 'operator');
  });

  it('should issue 7-day TTL for staff roles (dev, admin, manager)', () => {
    const user = {
      id: '123e4567-e89b-12d3-a456-426614174001',
      email: 'dev@applywizz.ai',
      role: 'dev' as const,
    };

    const session = issueUserJwt(user, TEST_JWT_SECRET);
    assert.equal(session.sessionTtlSeconds, 7 * 24 * 3600, 'Dev TTL should be 7 days');
  });
});
