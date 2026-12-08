import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ApplicationRow } from '../src/db/applications/types.js';
import type { LiveSubmitResult } from '../src/submitter/liveSubmit.js';
import { dispatchSynchronousSubmission, synchronousFailureDisposition } from '../src/server/routes/synchronousSubmission.js';

const result = { success: false, status: 'FAILED', applicationId: 'app-1' } as LiveSubmitResult;
const handlers = (calls: string[]) => ({
  greenhouse: async () => { calls.push('greenhouse'); return result; },
  ashby: async () => { calls.push('ashby'); return result; },
  lever: async () => { calls.push('lever'); return result; },
});
const application = (ats: ApplicationRow['ats']) => ({ ats } as ApplicationRow);

describe('synchronous submission dispatch', () => {
  it('reports the observed failure status without mutating it', () => {
    assert.deepEqual(synchronousFailureDisposition('APPLYING'), { httpStatus: 202, status: 'APPLYING' });
    assert.deepEqual(synchronousFailureDisposition('QUEUED'), { httpStatus: 500, status: 'QUEUED' });
    assert.deepEqual(synchronousFailureDisposition(null), { httpStatus: 500, status: 'UNKNOWN' });
  });

  it('uses the ATS-specific submitter while preserving Greenhouse fallback behavior', async () => {
    for (const [ats, expected] of [['greenhouse', 'greenhouse'], ['ashby', 'ashby'], ['lever', 'lever']] as const) {
      const calls: string[] = [];
      const dispatchHandlers = handlers(calls);
      const dispatched = await dispatchSynchronousSubmission(
        application(ats),
        'app-1',
        { headless: true },
        dispatchHandlers,
      );

      assert.equal(dispatched, result);
      assert.deepEqual(calls, [expected]);
    }
  });
});
