import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { getDbClient, isSupabaseConfigured } from '../src/db/client.js';

describe('PostgreSQL / DATABASE_URL Client Compatibility', () => {
  it('should report database as configured when DATABASE_URL is set', () => {
    const originalUrl = process.env.DATABASE_URL;
    try {
      process.env.DATABASE_URL = 'postgresql://postgres:postgres@localhost:5432/applywizz_sandbox';
      assert.equal(isSupabaseConfigured(), true, 'isSupabaseConfigured should be true when DATABASE_URL is set');
    } finally {
      if (originalUrl !== undefined) {
        process.env.DATABASE_URL = originalUrl;
      } else {
        delete process.env.DATABASE_URL;
      }
    }
  });

  it('should return client with .from() query builder chaining', () => {
    const client = getDbClient();
    assert.ok(typeof client.from === 'function', 'client should have .from method');
    const query = client.from('gh_users').select('email, role').eq('email', 'test@applywizz.ai');
    assert.ok(typeof query.then === 'function', 'query builder should be thenable');
  });
});
