import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildS3ObjectKey } from '../src/db/s3Storage.js';

describe('AWS S3 Storage Adapter Key Construction', () => {
  it('should build key with default greenhouse prefix and folder', () => {
    const key = buildS3ObjectKey('web_proofs', 'app-123_web.png');
    assert.equal(key, 'greenhouse/web_proofs/app-123_web.png');
  });

  it('should correctly format failed proofs, email proofs, and csv upload keys', () => {
    assert.equal(
      buildS3ObjectKey('failed_proofs', 'app-456_failed.png'),
      'greenhouse/failed_proofs/app-456_failed.png'
    );
    assert.equal(
      buildS3ObjectKey('email_proofs', 'app-789_mail_proof.png'),
      'greenhouse/email_proofs/app-789_mail_proof.png'
    );
    assert.equal(
      buildS3ObjectKey('csv_uploads', 'jobs_20261124.csv'),
      'greenhouse/csv_uploads/jobs_20261124.csv'
    );
  });
});
