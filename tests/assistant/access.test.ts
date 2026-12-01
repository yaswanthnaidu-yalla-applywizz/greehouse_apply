import test from 'node:test';
import assert from 'node:assert/strict';
import type { AuthenticatedRequest } from '../../src/server/middleware/auth.js';
import { assistantPrincipal, isAssistantRunVisible } from '../../src/server/routes/assistant.js';

function request(user: Record<string, unknown>): AuthenticatedRequest {
  return { user, headers: {} } as unknown as AuthenticatedRequest;
}

test('assistant principal uses only authenticated Supabase UUID and admin/dev role', () => {
  const adminId = '11111111-1111-4111-8111-111111111111';
  const devId = '22222222-2222-4222-8222-222222222222';
  assert.deepEqual(assistantPrincipal(request({ id: adminId, role: 'admin' })), { id: adminId, role: 'admin' });
  assert.deepEqual(assistantPrincipal(request({ id: devId, role: 'dev' })), { id: devId, role: 'dev' });
  assert.equal(assistantPrincipal(request({ id: adminId, role: 'operator' })), null);
  assert.equal(assistantPrincipal(request({ id: adminId, role: 'manager' })), null);
  assert.equal(assistantPrincipal(request({ role: 'dev' })), null);
  assert.equal(assistantPrincipal(request({ id: 'not-a-uuid', role: 'dev' })), null);
});

test('assistant runs are visible only to their owner', () => {
  const principal = { id: '11111111-1111-4111-8111-111111111111', role: 'admin' as const };
  assert.equal(isAssistantRunVisible(principal.id, principal), true);
  assert.equal(isAssistantRunVisible('22222222-2222-4222-8222-222222222222', principal), false);
});
