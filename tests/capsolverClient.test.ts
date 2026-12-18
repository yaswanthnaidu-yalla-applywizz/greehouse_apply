import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { config } from '../src/config/env.js';
import { solveCapSolverTask, type CapSolverTransport } from '../src/submitter/captcha/capsolverClient.js';

const task = {
  type: 'AntiTurnstileTaskProxyLess',
  websiteURL: 'https://example.com',
  websiteKey: 'site-key',
};

describe('CapSolver client', () => {
  let originalKey: string | undefined;

  beforeEach(() => {
    originalKey = config.CAPSOLVER_API_KEY;
    (config as any).CAPSOLVER_API_KEY = 'test-key';
  });

  afterEach(() => {
    (config as any).CAPSOLVER_API_KEY = originalKey;
  });

  it('polls processing then returns the ready solution', async () => {
    let polls = 0;
    const transport: CapSolverTransport = async (path) => {
      if (path === '/createTask') return { errorId: 0, taskId: 'tid-1' };
      polls += 1;
      if (polls === 1) return { errorId: 0, status: 'processing' };
      return { errorId: 0, status: 'ready', solution: { token: 't' } };
    };

    const result = await solveCapSolverTask(task, { transport, pollIntervalMs: 1 });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.solution.token).toBe('t');
      expect(result.attempt.taskId).toBe('tid-1');
    }
  });

  it('returns a capsolver error code when errorId > 0', async () => {
    const transport: CapSolverTransport = async () => ({
      errorId: 12,
      errorCode: 'ERROR_TASK_NOT_SUPPORTED',
    });

    const result = await solveCapSolverTask(task, { transport, pollIntervalMs: 1 });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errorCode).toBe('ERROR_TASK_NOT_SUPPORTED');
    }
  });

  it('returns transport_error when the transport rejects', async () => {
    const transport: CapSolverTransport = async () => {
      throw new Error('boom');
    };

    const result = await solveCapSolverTask(task, { transport, pollIntervalMs: 1 });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('transport_error');
    }
  });

  it('returns timeout when the budget is exhausted', async () => {
    const transport: CapSolverTransport = async (path) => {
      if (path === '/createTask') return { errorId: 0, taskId: 'tid-2' };
      return { errorId: 0, status: 'processing' };
    };

    const result = await solveCapSolverTask(task, {
      transport,
      pollIntervalMs: 1,
      timeoutMs: 30,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('timeout');
    }
  });

  it('returns missing_api_key without a network call when the key is absent', async () => {
    (config as any).CAPSOLVER_API_KEY = undefined;
    let called = false;
    const transport: CapSolverTransport = async () => {
      called = true;
      return { errorId: 0, taskId: 'tid-3' };
    };

    const result = await solveCapSolverTask(task, { transport, pollIntervalMs: 1 });

    expect(called).toBe(false);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('missing_api_key');
    }
  });
});
