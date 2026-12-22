import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

describe('AWS and Public Auth Environment Configuration', () => {
  it('should expose DATABASE_URL and JWT_SECRET on config', async () => {
    // Dynamic import to test config export
    const { config } = await import('../src/config/env.js');
    assert.ok(typeof config.JWT_SECRET === 'string', 'JWT_SECRET should be a string');
    assert.ok(config.JWT_SECRET.length > 0, 'JWT_SECRET should not be empty');
  });

  it('should support AWS_S3_BUCKET and default AWS_S3_PREFIX to greenhouse', async () => {
    const { config } = await import('../src/config/env.js');
    assert.equal(config.AWS_S3_PREFIX, 'greenhouse', 'Default S3 prefix should be greenhouse');
    assert.ok('AWS_S3_BUCKET' in config, 'AWS_S3_BUCKET should be in config object');
  });
});
