import assert from 'node:assert/strict';
import { describe, it, beforeEach } from 'node:test';
import { SubmitterPool } from '../src/submitter/submitterPool.js';
import type { ApplicationRow } from '../src/db/applications.js';

const unchangedRecovery = async () => 'unchanged' as const;

describe('Phase 1: SubmitterPool Backpressure & Idle Gating', () => {
  beforeEach(() => {
    process.env.SUBMISSION_POOL_SIZE = '3';
    process.env.SANDBOX = 'true';
  });

  it('dispatchQueue does not call DB when idleCount === 0', async () => {
    let dbCallCount = 0;
    const pool = new SubmitterPool({
      pollIntervalMs: 1000,
      dequeueFn: async () => {
        dbCallCount++;
        return null;
      },
      updateStatusFn: async () => true,
      recoverForShutdownFn: unchangedRecovery,
    });

    try {
      // Simulate all 3 workers being busy by assigning dummy in-flight entries
      const dummyApp1: ApplicationRow = { id: 'app-1', applywizz_id: 'AWL-1', job_url: 'https://gh.io/1', status: 'QUEUED' } as any;
      const dummyApp2: ApplicationRow = { id: 'app-2', applywizz_id: 'AWL-2', job_url: 'https://gh.io/2', status: 'QUEUED' } as any;
      const dummyApp3: ApplicationRow = { id: 'app-3', applywizz_id: 'AWL-3', job_url: 'https://gh.io/3', status: 'QUEUED' } as any;

      void pool.enqueue(dummyApp1);
      void pool.enqueue(dummyApp2);
      void pool.enqueue(dummyApp3);

      assert.equal(pool.getIdleCount(), 0, 'idleCount should be 0 when all 3 workers are assigned');

      const result = await pool.dispatchOnce();
      assert.equal(result.dequeued, 0, 'dequeued count must be 0 when idleCount is 0');
      assert.equal(dbCallCount, 0, 'dequeueFn must NOT be called when idleCount is 0');
    } finally {
      await pool.stop();
    }
  });

  it('dispatchQueue dequeues exactly idleCount=3 when 3 workers idle', async () => {
    let availableQueue = [
      { id: 'app-1', applywizz_id: 'AWL-1', job_url: 'https://gh.io/1', status: 'QUEUED' } as ApplicationRow,
      { id: 'app-2', applywizz_id: 'AWL-2', job_url: 'https://gh.io/2', status: 'QUEUED' } as ApplicationRow,
      { id: 'app-3', applywizz_id: 'AWL-3', job_url: 'https://gh.io/3', status: 'QUEUED' } as ApplicationRow,
      { id: 'app-4', applywizz_id: 'AWL-4', job_url: 'https://gh.io/4', status: 'QUEUED' } as ApplicationRow,
      { id: 'app-5', applywizz_id: 'AWL-5', job_url: 'https://gh.io/5', status: 'QUEUED' } as ApplicationRow,
    ];

    const pool = new SubmitterPool({
      pollIntervalMs: 1000,
      dequeueFn: async () => {
        return availableQueue.shift() || null;
      },
      updateStatusFn: async () => true,
      recoverForShutdownFn: unchangedRecovery,
    });

    try {
      assert.equal(pool.getIdleCount(), 3, 'initial idle count should be 3');

      const result = await pool.dispatchOnce();
      assert.equal(result.dequeued, 3, 'should dequeue exactly 3 applications when 3 workers are idle');
      assert.equal(result.idleWorkers, 0, 'idle workers should become 0 after dispatching 3');
      assert.equal(result.inFlight, 3, 'inFlight applications should be exactly 3');
      assert.equal(availableQueue.length, 2, '2 applications should remain in DB queue, not drained prematurely');
    } finally {
      await pool.stop();
    }
  });

  it('stop() requeues evidence-free in-flight applications', async () => {
    const recoveredIds: string[] = [];
    const pool = new SubmitterPool({
      pollIntervalMs: 1000,
      recoverForShutdownFn: async (id) => {
        recoveredIds.push(id);
        return 'requeued';
      },
    });

    try {
      const dummyApp1: ApplicationRow = { id: 'app-rev-1', applywizz_id: 'AWL-1', job_url: 'https://gh.io/1', status: 'QUEUED' } as any;
      const dummyApp2: ApplicationRow = { id: 'app-rev-2', applywizz_id: 'AWL-2', job_url: 'https://gh.io/2', status: 'QUEUED' } as any;

      void pool.enqueue(dummyApp1);
      void pool.enqueue(dummyApp2);

      const snapBefore = pool.getSnapshot();
      assert.equal(snapBefore.inFlightCount, 2);

      await pool.stop();

      const snapAfter = pool.getSnapshot();
      assert.equal(snapAfter.inFlightCount, 0, 'inFlightCount should be 0 after stop()');
      assert.ok(recoveredIds.includes('app-rev-1'), 'app-rev-1 should be recovered to QUEUED');
      assert.ok(recoveredIds.includes('app-rev-2'), 'app-rev-2 should be recovered to QUEUED');
    } finally {
      await pool.stop();
    }
  });

  it('SIGINT triggers same revert path as stop()', async () => {
    const recoveredIds: string[] = [];
    const pool = new SubmitterPool({
      pollIntervalMs: 1000,
      recoverForShutdownFn: async (id) => {
        recoveredIds.push(id);
        return 'requeued';
      },
    });

    try {
      const dummyApp: ApplicationRow = { id: 'app-sig-1', applywizz_id: 'AWL-SIG', job_url: 'https://gh.io/sig', status: 'QUEUED' } as any;
      void pool.enqueue(dummyApp);

      assert.equal(pool.getSnapshot().inFlightCount, 1);

      await pool.handleShutdownSignal('SIGINT');

      assert.equal(pool.getSnapshot().inFlightCount, 0, 'inFlightCount should be 0 after SIGINT');
      assert.ok(recoveredIds.includes('app-sig-1'), 'in-flight app should be recovered to QUEUED on SIGINT');
    } finally {
      await pool.stop();
    }
  });

  it('shutdown preserves web proof, holds submitted-only rows, and leaves completed rows unchanged', async () => {
    const state = new Map([
      ['app-requeue', { status: 'APPLYING', submitted_at: null as string | null, proof_web_url: null as string | null }],
      ['app-proof', { status: 'APPLYING', submitted_at: '2026-11-25T00:00:00Z', proof_web_url: 'https://proof/web.png' }],
      ['app-submitted', { status: 'APPLYING', submitted_at: '2026-11-25T00:00:00Z', proof_web_url: null }],
      ['app-completed', { status: 'APPLIED', submitted_at: '2026-11-25T00:00:00Z', proof_web_url: null }],
    ]);
    const pool = new SubmitterPool({
      poolSize: 4,
      recoverForShutdownFn: async (id) => {
        const row = state.get(id);
        if (!row || row.status !== 'APPLYING') return 'unchanged';
        if (row.proof_web_url) {
          row.status = 'EMAIL_PROOF_PENDING';
          return 'proof_pending';
        }
        if (row.submitted_at) return 'held';
        row.status = 'QUEUED';
        return 'requeued';
      },
    });

    try {
      for (const id of state.keys()) {
        void pool.enqueue({ id, applywizz_id: id, job_url: `https://gh.io/${id}`, status: 'APPLYING' } as ApplicationRow);
      }

      await pool.stop();

      assert.equal(state.get('app-requeue')?.status, 'QUEUED');
      assert.equal(state.get('app-proof')?.status, 'EMAIL_PROOF_PENDING');
      assert.equal(state.get('app-submitted')?.status, 'APPLYING');
      assert.equal(state.get('app-completed')?.status, 'APPLIED');
      assert.equal(pool.getSnapshot().inFlightCount, 0);
    } finally {
      await pool.stop();
    }
  });

  it('waits for an active browser submit before attempting shutdown recovery', async () => {
    let releaseSubmit!: (result: any) => void;
    let markSubmitStarted!: () => void;
    const submitStarted = new Promise<void>((resolve) => { markSubmitStarted = resolve; });
    let recoveryCalls = 0;
    let dequeued = false;
    const pool = new SubmitterPool({
      poolSize: 1,
      pollIntervalMs: 1,
      dequeueFn: async () => {
        if (dequeued) return null;
        dequeued = true;
        return { id: 'app-active', applywizz_id: 'AWL-active', job_url: 'https://gh.io/active', status: 'QUEUED' } as ApplicationRow;
      },
      updateStatusFn: async () => true,
      submitFn: async () => new Promise((resolve) => {
        releaseSubmit = resolve;
        markSubmitStarted();
      }),
      recoverForShutdownFn: async () => {
        recoveryCalls += 1;
        return 'requeued';
      },
    });

    try {
      pool.start();
      await submitStarted;

      let stopCompleted = false;
      const stopping = pool.stop().then(() => { stopCompleted = true; });
      await Promise.resolve();
      assert.equal(stopCompleted, false);
      assert.equal(recoveryCalls, 0, 'active submission must finish before a queued retry is created');

      releaseSubmit({ status: 'APPLIED', hasEmailProof: true });
      await stopping;

      assert.equal(recoveryCalls, 0, 'completed submission is removed from in-flight recovery');
      assert.equal(pool.getSnapshot().inFlightCount, 0);
    } finally {
      releaseSubmit?.({ status: 'APPLIED', hasEmailProof: true });
      await pool.stop();
    }
  });

  it('holds an uncertain post-click result in APPLYING without retrying or marking FAILED', async () => {
    const statusWrites: string[] = [];
    let requeueCalls = 0;
    const pool = new SubmitterPool({
      poolSize: 1,
      pollIntervalMs: 1000,
      dequeueFn: async () => null,
      updateStatusFn: async (_id, status) => { statusWrites.push(status); return true; },
      submitFn: async () => ({
        success: false,
        status: 'FAILED',
        applicationId: 'app-uncertain',
        errorMessage: 'confirmation timed out',
        submissionIntentAttempted: true,
      }),
      requeueFn: async () => { requeueCalls += 1; return { requeued: true } as any; },
      recoverForShutdownFn: unchangedRecovery,
    });

    try {
      pool.start();
      const result = await pool.enqueue({
        id: 'app-uncertain', applywizz_id: 'AWL-uncertain',
        job_url: 'https://gh.io/uncertain', status: 'QUEUED',
      } as ApplicationRow);
      assert.equal(result.status, 'FAILED');
      assert.equal(requeueCalls, 0);
      assert.deepEqual(statusWrites, ['APPLYING']);
    } finally {
      await pool.stop();
    }
  });

  it('recovers a row claimed by dequeue while shutdown is starting', async () => {
    let finishDequeue!: (application: ApplicationRow) => void;
    let markDequeueStarted!: () => void;
    const dequeueStarted = new Promise<void>((resolve) => { markDequeueStarted = resolve; });
    const recoveredIds: string[] = [];
    const pool = new SubmitterPool({
      poolSize: 1,
      pollIntervalMs: 1,
      dequeueFn: async () => {
        markDequeueStarted();
        return new Promise((resolve) => { finishDequeue = resolve; });
      },
      recoverForShutdownFn: async (id) => {
        recoveredIds.push(id);
        return 'requeued';
      },
    });

    try {
      pool.start();
      await dequeueStarted;

      const stopping = pool.stop();
      finishDequeue({
        id: 'app-claimed-during-stop',
        applywizz_id: 'AWL-claimed-during-stop',
        job_url: 'https://gh.io/claimed-during-stop',
        status: 'APPLYING',
      } as ApplicationRow);
      await stopping;

      assert.deepEqual(recoveredIds, ['app-claimed-during-stop']);
      assert.equal(pool.getSnapshot().inFlightCount, 0);
    } finally {
      await pool.stop();
    }
  });

  it('APPLYING count in DB never exceeds SUBMISSION_POOL_SIZE during dispatch cycle', async () => {
    const poolSize = 3;
    let totalQueuedApplications = Array.from({ length: 10 }, (_, i) => ({
      id: `app-limit-${i}`,
      applywizz_id: `AWL-${i}`,
      job_url: `https://gh.io/${i}`,
      status: 'QUEUED',
    })) as ApplicationRow[];

    const pool = new SubmitterPool({
      pollIntervalMs: 1000,
      dequeueFn: async () => {
        return totalQueuedApplications.shift() || null;
      },
      updateStatusFn: async () => true,
      recoverForShutdownFn: unchangedRecovery,
    });

    try {
      // Run first dispatch
      const firstCycle = await pool.dispatchOnce();
      assert.ok(firstCycle.inFlight <= poolSize, `inFlight (${firstCycle.inFlight}) must never exceed poolSize (${poolSize})`);
      assert.equal(firstCycle.dequeued, 3);

      // Run second dispatch immediately while workers are still busy
      const secondCycle = await pool.dispatchOnce();
      assert.equal(secondCycle.dequeued, 0, 'second dispatch while full must dequeue 0');
      assert.ok(secondCycle.inFlight <= poolSize, `inFlight (${secondCycle.inFlight}) must not exceed poolSize`);

      // Ensure remaining 7 apps were NOT drained into memory
      assert.equal(totalQueuedApplications.length, 7, '7 apps should still remain in the database queue');
    } finally {
      await pool.stop();
    }
  });
});
