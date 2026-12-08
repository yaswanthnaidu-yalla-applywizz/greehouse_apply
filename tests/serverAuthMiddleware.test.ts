import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import net from 'node:net';
import { describe, it } from 'node:test';
import type { Response } from 'express';
import { requireAuth, type AuthenticatedRequest } from '../src/server/middleware/auth.js';
import { requireRole } from '../src/server/routes/requireRole.js';
import { getAuthenticatedCaEmail } from '../src/server/workHistoryAuth.js';
import { wsManager } from '../src/server/ws.js';

const envKeys = ['NODE_ENV', 'SANDBOX', 'FORCE_MEMORY_DB', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'] as const;

function withEnv(values: Partial<Record<(typeof envKeys)[number], string>>, run: () => Promise<void> | void) {
  const previous = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  for (const key of envKeys) {
    if (values[key] === undefined) delete process.env[key];
    else process.env[key] = values[key];
  }
  return Promise.resolve()
    .then(run)
    .finally(() => {
      for (const key of envKeys) {
        const value = previous[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
}

function responseRecorder() {
  let statusCode = 200;
  let body: unknown;
  const res = {
    status(code: number) {
      statusCode = code;
      return this;
    },
    json(value: unknown) {
      body = value;
      return this;
    },
  } as unknown as Response;
  return { res, get statusCode() { return statusCode; }, get body() { return body; } };
}

describe('server authentication middleware', () => {
  it('rejects production auth when Supabase is unconfigured, regardless of bypass and identity headers', async () => {
    await withEnv({ NODE_ENV: 'production', FORCE_MEMORY_DB: 'true' }, async () => {
      const req = {
        headers: {
          'x-test-bypass': 'true',
          'x-user-email': 'attacker@applywizz.ai',
          'x-user-role': 'admin',
        },
        query: {},
      } as unknown as AuthenticatedRequest;
      const res = responseRecorder();
      let continued = false;

      await requireAuth(req, res.res, () => { continued = true; });

      assert.equal(continued, false);
      assert.equal(res.statusCode, 503);
      assert.equal(req.user, undefined);
    });
  });

  it('rejects a production x-test-bypass header even when auth is configured', async () => {
    await withEnv({
      NODE_ENV: 'production',
      SUPABASE_URL: 'https://auth-test.invalid',
      SUPABASE_SERVICE_ROLE_KEY: 'test-service-key',
    }, async () => {
      const req = {
        headers: {
          'x-test-bypass': 'true',
          'x-user-email': 'attacker@applywizz.ai',
          'x-user-role': 'admin',
        },
        query: {},
      } as unknown as AuthenticatedRequest;
      const res = responseRecorder();
      let continued = false;

      await requireAuth(req, res.res, () => { continued = true; });

      assert.equal(continued, false);
      assert.equal(res.statusCode, 401);
      assert.equal(req.user, undefined);
    });
  });

  it('does not let production role checks trust x-test-bypass or identity headers', async () => {
    await withEnv({ NODE_ENV: 'production', FORCE_MEMORY_DB: 'true' }, () => {
      const req = {
        headers: {
          'x-test-bypass': 'true',
          'x-user-email': 'attacker@applywizz.ai',
          'x-user-role': 'admin',
        },
        user: { email: 'operator@applywizz.ai', role: 'operator' },
      } as unknown as AuthenticatedRequest;
      const res = responseRecorder();
      let continued = false;

      requireRole('admin')(req, res.res, () => { continued = true; });

      assert.equal(continued, false);
      assert.equal(res.statusCode, 403);
    });
  });

  it('keeps synthetic identity headers available in explicit test mode', async () => {
    await withEnv({ NODE_ENV: 'test', FORCE_MEMORY_DB: 'true' }, async () => {
      const req = {
        headers: { 'x-user-email': 'test-admin@applywizz.ai', 'x-user-role': 'admin' },
      } as unknown as AuthenticatedRequest;
      const res = responseRecorder();

      await requireAuth(req, res.res, () => undefined);

      assert.equal(res.statusCode, 200);
      assert.equal(req.user?.email, 'test-admin@applywizz.ai');
      assert.equal(req.user?.role, 'admin');
    });
  });

  it('rejects production sandbox auto-login regardless of caller identity headers', async () => {
    await withEnv({ NODE_ENV: 'production', SANDBOX: 'true', FORCE_MEMORY_DB: 'true' }, async () => {
      const req = {
        headers: { 'x-user-email': 'attacker@applywizz.ai', 'x-user-role': 'admin' },
      } as unknown as AuthenticatedRequest;
      const res = responseRecorder();
      let continued = false;

      await requireAuth(req, res.res, () => { continued = true; });

      assert.equal(continued, false);
      assert.equal(res.statusCode, 503);
      assert.equal(req.user, undefined);
    });
  });

  it('keeps sandbox auto-login fixed in non-production', async () => {
    await withEnv({ NODE_ENV: 'development', SANDBOX: 'true', FORCE_MEMORY_DB: 'true' }, async () => {
      const req = {
        headers: { 'x-user-email': 'attacker@applywizz.ai', 'x-user-role': 'admin' },
      } as unknown as AuthenticatedRequest;
      const res = responseRecorder();

      await requireAuth(req, res.res, () => undefined);

      assert.equal(req.user?.email, 'yaswanthnaiduyalla@applywizz.ai');
      assert.equal(req.user?.role, 'dev');
    });
  });

  it('does not treat x-user-email as an authenticated production identity', async () => {
    await withEnv({ NODE_ENV: 'production' }, () => {
      const req = { headers: { 'x-user-email': 'attacker@applywizz.ai' } } as unknown as AuthenticatedRequest;
      assert.equal(getAuthenticatedCaEmail(req), null);
    });
  });

  it('rejects production websocket bypass when Supabase is unconfigured', async () => {
    await withEnv({ NODE_ENV: 'production', FORCE_MEMORY_DB: 'true' }, async () => {
      const server = createServer();
      wsManager.init(server);
      server.listen(0, '127.0.0.1');
      await new Promise<void>((resolve) => server.once('listening', resolve));
      const address = server.address();
      assert.ok(address && typeof address !== 'string');

      const socket = net.connect(address.port, '127.0.0.1');
      let response = '';
      const headersReceived = new Promise<void>((resolve) => {
        socket.on('data', (chunk) => {
          response += chunk.toString();
          if (response.includes('\r\n\r\n')) {
            socket.destroy();
            resolve();
          }
        });
      });
      socket.write(
        'GET /ws HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nx-test-bypass: true\r\nx-user-email: attacker@applywizz.ai\r\nx-user-role: admin\r\n\r\n'
      );
      await headersReceived;

      assert.match(response, /^HTTP\/1\.1 503 Service Unavailable/);
      wsManager.close();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    });
  });

  it('rejects production websocket sandbox auto-login', async () => {
    await withEnv({ NODE_ENV: 'production', SANDBOX: 'true', FORCE_MEMORY_DB: 'true' }, async () => {
      const server = createServer();
      wsManager.init(server);
      server.listen(0, '127.0.0.1');
      await new Promise<void>((resolve) => server.once('listening', resolve));
      const address = server.address();
      assert.ok(address && typeof address !== 'string');

      const socket = net.connect(address.port, '127.0.0.1');
      let response = '';
      const headersReceived = new Promise<void>((resolve) => {
        socket.on('data', (chunk) => {
          response += chunk.toString();
          if (response.includes('\r\n\r\n')) {
            socket.destroy();
            resolve();
          }
        });
      });
      socket.write(
        'GET /ws HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n'
      );
      await headersReceived;

      assert.match(response, /^HTTP\/1\.1 503 Service Unavailable/);
      wsManager.close();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    });
  });
});
