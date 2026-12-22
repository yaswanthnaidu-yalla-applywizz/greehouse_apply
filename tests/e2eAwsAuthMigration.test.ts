import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'module';
import {
  verifyTotp,
  issueUserJwt,
  verifyUserJwt,
  generateTotpEnrollment,
} from '../src/server/services/nativeAuthService.js';
import { requireAuth, AuthenticatedRequest } from '../src/server/middleware/auth.js';
import { buildS3ObjectKey, getPublicS3Url } from '../src/db/s3Storage.js';
import { config } from '../src/config/env.js';

const require = createRequire(import.meta.url);
const { generateSync } = require('otplib');

describe('End-to-End AWS Migration & Public Auth Lifecycle', () => {
  const existingSecretFromSupabaseMigration = 'F5FABMRU2AEJAQGTOOU7HKOYCCRPBXDH';

  it('1. Existing user logs in using Microsoft Authenticator TOTP and gets signed JWT', () => {
    // Generate valid 6-digit code using the migrated secret
    const code = generateSync({ secret: existingSecretFromSupabaseMigration });
    assert.equal(typeof code, 'string');
    assert.equal(code.length, 6);

    // Backend verifies code against user.totp_secret
    const isCodeValid = verifyTotp(code, existingSecretFromSupabaseMigration);
    assert.equal(isCodeValid, true, 'Migrated secret must validate current code without re-enrollment');

    // Issue session JWT
    const user = {
      id: 'ef3efb7f-2cd2-42bc-a054-6b9bb545c1cd',
      email: 'yaswanthnaiduyalla@applywizz.ai',
      role: 'dev' as const,
    };
    const session = issueUserJwt(user, config.JWT_SECRET);
    assert.ok(session.token.length > 0);
    assert.equal(session.sessionTtlSeconds, 7 * 24 * 3600, 'Dev gets 7-day session');

    // Verify token payload
    const decoded = verifyUserJwt(session.token, config.JWT_SECRET);
    assert.equal(decoded?.email, 'yaswanthnaiduyalla@applywizz.ai');
    assert.equal(decoded?.role, 'dev');
  });

  it('2. requireAuth middleware verifies JWT and populates req.user', async () => {
    const operatorUser = {
      id: 'op-1234',
      email: 'operator1@applywizz.ai',
      role: 'operator' as const,
    };
    const session = issueUserJwt(operatorUser, config.JWT_SECRET);

    const req = {
      headers: {
        authorization: `Bearer ${session.token}`,
      },
      query: {},
    } as AuthenticatedRequest;

    let calledNext = false;
    await requireAuth(req, {} as any, () => {
      calledNext = true;
    });

    assert.equal(calledNext, true, 'requireAuth should allow authenticated request');
    assert.equal(req.user.email, 'operator1@applywizz.ai');
    assert.equal(req.user.role, 'operator');
  });

  it('3. New user signup generates TOTP enrollment secret, QR code, and URI', async () => {
    const enrollment = await generateTotpEnrollment('newoperator@applywizz.ai');
    assert.ok(enrollment.secret.length >= 16);
    assert.ok(enrollment.uri.includes('newoperator%40applywizz.ai') || enrollment.uri.includes('newoperator@applywizz.ai'));
    assert.ok(enrollment.qrCode.startsWith('data:image/png;base64,'));

    // Authenticator enters first code to verify
    const firstCode = generateSync({ secret: enrollment.secret });
    const verified = verifyTotp(firstCode, enrollment.secret);
    assert.equal(verified, true, 'Enrollment verification should succeed');
  });

  it('4. S3 storage generates structured gh_ keys under greenhouse/ prefix', () => {
    const webProofKey = buildS3ObjectKey('web_proofs', 'app-uuid-1_web.png');
    assert.equal(webProofKey, 'greenhouse/gh_web_proofs/app-uuid-1_web.png');

    const failedProofKey = buildS3ObjectKey('failed_proofs', 'app-uuid-2_failed.png');
    assert.equal(failedProofKey, 'greenhouse/gh_failed_proofs/app-uuid-2_failed.png');

    const emailProofKey = buildS3ObjectKey('email_proofs', 'app-uuid-3_mail_proof.png');
    assert.equal(emailProofKey, 'greenhouse/gh_email_proofs/app-uuid-3_mail_proof.png');

    const csvKey = buildS3ObjectKey('csv_uploads', 'jobs_today.csv');
    assert.equal(csvKey, 'greenhouse/gh_csv_uploads/jobs_today.csv');
  });
});
