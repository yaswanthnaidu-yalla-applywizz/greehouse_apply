import assert from 'node:assert/strict';
import test from 'node:test';
import type { ScannedJobTemplate } from '../../src/types/index.js';
import { scanFreshJob, snapshotScannedJobTemplate } from '../../src/assistant/jobUrl.js';

function template(jobTitle: string): ScannedJobTemplate {
  return {
    jobUrl: 'https://boards.greenhouse.io/acme/jobs/123',
    companyName: 'Acme',
    jobTitle,
    fields: [],
    scannedAt: new Date().toISOString(),
    isExpired: false,
    ats: 'greenhouse',
  };
}

test('each scan result snapshot owns immutable template data', () => {
  const sourceA = template('Engineer A');
  const sourceB = template('Engineer B');
  const runA = snapshotScannedJobTemplate(sourceA);
  const runB = snapshotScannedJobTemplate(sourceB);

  assert.notEqual(runA, runB);
  assert.equal(runA.jobTitle, 'Engineer A');
  assert.equal(runB.jobTitle, 'Engineer B');
  assert.ok(Object.isFrozen(runA));
  assert.throws(() => { (runA as { jobTitle: string }).jobTitle = 'Replaced'; }, TypeError);
  assert.equal(sourceA.jobTitle, 'Engineer A');
});

test('fresh scan fails closed until process-level proxy egress can be enforced', async () => {
  await assert.rejects(scanFreshJob('https://boards.greenhouse.io/acme/jobs/123'), /OS network boundary/);
});
