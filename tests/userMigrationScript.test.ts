import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildUserMigrationRow } from '../scripts/migrateAuthUsersToPublic.js';

describe('Public Auth User Migration', () => {
  it('should map Supabase auth.users and auth.mfa_factors to gh_users record', () => {
    const authUser = {
      id: 'ef3efb7f-2cd2-42bc-a054-6b9bb545c1cd',
      email: 'YaswanthNaiduYalla@ApplyWizz.ai',
      raw_user_meta_data: { full_name: 'Yaswanth Naidu' },
      raw_app_meta_data: { role: 'dev' },
      last_sign_in_at: '2026-11-20T10:00:00Z',
    };

    const factor = {
      factor_type: 'totp',
      status: 'verified',
      secret: 'F5FABMRU2AEJAQGTOOU7HKOYCCRPBXDH',
      created_at: '2026-11-15T08:00:00Z',
    };

    const row = buildUserMigrationRow(authUser, factor);

    assert.equal(row.id, 'ef3efb7f-2cd2-42bc-a054-6b9bb545c1cd');
    assert.equal(row.email, 'yaswanthnaiduyalla@applywizz.ai');
    assert.equal(row.name, 'Yaswanth Naidu');
    assert.equal(row.role, 'dev');
    assert.equal(row.totp_secret, 'F5FABMRU2AEJAQGTOOU7HKOYCCRPBXDH');
    assert.equal(row.totp_verified, true);
    assert.equal(row.totp_enrolled_at, '2026-11-15T08:00:00Z');
  });

  it('should handle users without MFA factors as unverified', () => {
    const authUser = {
      id: '11111111-2222-3333-4444-555555555555',
      email: 'operator@applywizz.ai',
      raw_user_meta_data: {},
      raw_app_meta_data: {},
      last_sign_in_at: null,
    };

    const row = buildUserMigrationRow(authUser, null);

    assert.equal(row.totp_secret, null);
    assert.equal(row.totp_verified, false);
    assert.equal(row.totp_enrolled_at, null);
  });
});
