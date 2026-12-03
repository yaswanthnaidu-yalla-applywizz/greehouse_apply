/**
 * @fileoverview Minimal CapSolver HTTP client (createTask + getTaskResult).
 *
 * Never throws, never logs secrets. One solve attempt per call; no internal retry.
 */

import axios from 'axios';
import { config } from '../../config/env.js';
import { createLogger } from '../../utils/logger.js';

const log = createLogger('CapSolver');

export interface CapSolverTaskRequest {
  type: string;
  websiteURL: string;
  websiteKey: string;
  pageAction?: string;
  proxy?: string;
  userAgent?: string;
  metadata?: { action?: string; cdata?: string };
}

export interface CapSolverSolution {
  token?: string;
  gRecaptchaResponse?: string;
  cookies?: string;
  userAgent?: string;
}

export interface CapSolverAttempt {
  taskId?: string;
  startedAt: string;
  finishedAt: string;
  latencyMs: number;
  outcome: 'solved' | 'failed' | 'timeout' | 'error';
  errorCode?: string | null;
}

export type CapSolverResult =
  | { ok: true; solution: CapSolverSolution; attempt: CapSolverAttempt }
  | { ok: false; reason: string; errorCode?: string; attempt: CapSolverAttempt };

export type CapSolverTransport = (
  path: '/createTask' | '/getTaskResult',
  body: unknown
) => Promise<any>;

const defaultTransport: CapSolverTransport = async (path, body) => {
  const response = await axios.post(`${config.CAPSOLVER_API_BASE}${path}`, body, { timeout: 15_000 });
  return response.data;
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function solveCapSolverTask(
  task: CapSolverTaskRequest,
  opts?: {
    timeoutMs?: number;
    pollIntervalMs?: number;
    transport?: CapSolverTransport;
  }
): Promise<CapSolverResult> {
  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();
  const timeoutMs = opts?.timeoutMs ?? config.CAPSOLVER_TIMEOUT_MS;
  const pollIntervalMs = opts?.pollIntervalMs ?? config.CAPSOLVER_POLL_INTERVAL_MS;
  const transport = opts?.transport ?? defaultTransport;

  let taskId: string | undefined;

  const finish = (
    outcome: CapSolverAttempt['outcome'],
    extra: { reason?: string; errorCode?: string; solution?: CapSolverSolution }
  ): CapSolverResult => {
    const finishedMs = Date.now();
    const attempt: CapSolverAttempt = {
      taskId,
      startedAt,
      finishedAt: new Date(finishedMs).toISOString(),
      latencyMs: finishedMs - startedMs,
      outcome,
      errorCode: extra.errorCode ?? null,
    };
    log.info(
      `[CapSolver] task=${task.type} taskId=${taskId ?? '-'} latency=${attempt.latencyMs}ms outcome=${outcome} errorCode=${extra.errorCode ?? '-'}`
    );
    if (extra.solution) {
      return { ok: true, solution: extra.solution, attempt };
    }
    return { ok: false, reason: extra.reason ?? 'capsolver_error', errorCode: extra.errorCode, attempt };
  };

  if (!config.CAPSOLVER_API_KEY) {
    return finish('error', { reason: 'missing_api_key' });
  }

  try {
    const created = await transport('/createTask', {
      clientKey: config.CAPSOLVER_API_KEY,
      task,
    });

    if (created?.errorId > 0) {
      return finish('failed', {
        reason: 'capsolver_error',
        errorCode: String(created?.errorCode ?? 'CAPSOLVER_ERROR'),
      });
    }

    taskId = created?.taskId;
    if (!taskId) {
      return finish('failed', { reason: 'capsolver_error', errorCode: 'NO_TASK_ID' });
    }

    while (true) {
      if (Date.now() - startedMs >= timeoutMs) {
        return finish('timeout', { reason: 'timeout', errorCode: 'TIMEOUT' });
      }

      await sleep(pollIntervalMs);

      if (Date.now() - startedMs >= timeoutMs) {
        return finish('timeout', { reason: 'timeout', errorCode: 'TIMEOUT' });
      }

      const polled = await transport('/getTaskResult', {
        clientKey: config.CAPSOLVER_API_KEY,
        taskId,
      });

      if (polled?.errorId > 0) {
        return finish('failed', {
          reason: 'capsolver_error',
          errorCode: String(polled?.errorCode ?? 'CAPSOLVER_ERROR'),
        });
      }

      if (polled?.status === 'ready' && polled.solution && typeof polled.solution === 'object') {
        return finish('solved', { solution: polled.solution as CapSolverSolution });
      }
    }
  } catch {
    return finish('error', { reason: 'transport_error', errorCode: 'HTTP_ERROR' });
  }
}
