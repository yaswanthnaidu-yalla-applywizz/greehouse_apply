import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { requireAuth, AuthenticatedRequest } from '../src/server/middleware/auth.js';
import { issueUserJwt } from '../src/server/services/nativeAuthService.js';
import { config } from '../src/config/env.js';

describe('requireAuth Middleware with JWT', () => {
  it('should reject requests with missing token', async () => {
    let statusCode = 0;
    let jsonResponse: any = null;

    const req = {
      headers: {},
      query: {},
    } as AuthenticatedRequest;

    const res = {
      status(code: number) {
        statusCode = code;
        return this;
      },
      json(data: any) {
        jsonResponse = data;
      },
    } as any;

    let calledNext = false;
    await requireAuth(req, res, () => {
      calledNext = true;
    });

    assert.equal(calledNext, false, 'Should not proceed to next');
    assert.equal(statusCode, 401, 'Should return 401');
    assert.ok(jsonResponse?.error?.includes('Unauthorized'), 'Should report unauthorized');
  });

  it('should accept requests with valid JWT and populate req.user', async () => {
    const user = {
      id: 'test-user-id-1234',
      email: 'operator@applywizz.ai',
      role: 'operator' as const,
    };

    const session = issueUserJwt(user, config.JWT_SECRET);

    const req = {
      headers: {
        authorization: `Bearer ${session.token}`,
      },
      query: {},
    } as AuthenticatedRequest;

    const res = {
      status() {
        return this;
      },
      json() {},
    } as any;

    let calledNext = false;
    await requireAuth(req, res, () => {
      calledNext = true;
    });

    assert.equal(calledNext, true, 'Should proceed to next()');
    assert.ok(req.user, 'req.user should be populated');
    assert.equal(req.user.email, 'operator@applywizz.ai');
    assert.equal(req.user.role, 'operator');
  });
});
