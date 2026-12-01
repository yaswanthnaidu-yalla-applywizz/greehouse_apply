import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import type { ApplicationRow } from '../src/db/applications/types.js';
import { scannedFieldsToResolvedShells } from '../src/db/applicationFieldHydration.js';
import { exportScannedJobs } from '../src/scanner/exportScannedJobs.js';
import type { ScannedJobTemplate } from '../src/types/index.js';
import { SubmitterPool } from '../src/submitter/submitterPool.js';

describe('Lever offline persistence to confirmation', () => {
  it('preserves exported fields through resolver hydration and confirms only mocked post-Apply evidence', async () => {
    const fixtureDirectory = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
    const directory = await mkdtemp(path.join(fixtureDirectory, 'lever-offline-e2e-'));
    const priorMemoryMode = process.env.FORCE_MEMORY_DB;
    process.env.FORCE_MEMORY_DB = 'true';
    try {
      const template: ScannedJobTemplate = {
        jobUrl: 'https://jobs.lever.co/acme/123e4567-e89b-12d3-a456-426614174000',
        companyName: 'Acme',
        jobTitle: 'Software Engineer',
        scannedAt: new Date(0).toISOString(),
        isExpired: false,
        ats: 'lever',
        fields: [{
          fieldId: 'work_authorization',
          name: 'work_authorization',
          type: 'select',
          label: 'Are you authorized to work in the United States?',
          isRequired: true,
          options: ['Yes', 'No'],
          metadata: { selector: 'select[name="work_authorization"]', section: 'Eligibility' },
        }],
      };

      const exported = await exportScannedJobs([template], directory);
      const persisted = JSON.parse(await readFile(exported.jsonPath, 'utf8')) as ScannedJobTemplate[];
      const [stored] = persisted;
      assert.equal(stored.ats, 'lever');
      assert.equal(stored.jobUrl, template.jobUrl);

      const [resolverField] = scannedFieldsToResolvedShells(stored.fields);
      assert.equal(resolverField.fieldId, 'work_authorization');
      assert.equal(resolverField.isRequired, true);
      assert.deepEqual(resolverField.options, ['Yes', 'No']);
      assert.deepEqual(resolverField.metadata, template.fields[0].metadata);

      const app: ApplicationRow = {
        id: 'synthetic-lever-app',
        applywizz_id: 'synthetic-candidate',
        job_url: stored.jobUrl,
        status: 'QUEUED',
        ats: stored.ats,
        resolved_fields: [resolverField],
      };
      const transitions: string[] = [];
      const pool = new SubmitterPool({
        poolSize: 1,
        updateStatusFn: async (_id, status) => { transitions.push(status); return true; },
        requeueFn: async () => ({ requeued: false, retryCount: 0 }),
        submitLeverFn: async (submitted) => {
          assert.equal(submitted.ats, 'lever');
          assert.equal(submitted.job_url, template.jobUrl);
          // The injected adapter models explicit post-Apply confirmation evidence.
          transitions.push('MOCK_POST_APPLY_CONFIRMATION');
          return {
            success: true,
            status: 'APPLIED',
            applicationId: submitted.id!,
            submitClicked: true,
            submitClickedAt: new Date(0).toISOString(),
          };
        },
      });

      const resultPromise = pool.enqueue(app);
      const runWorker = Reflect.get(pool, 'runWorker');
      await runWorker.call(pool, 0);
      const result = await resultPromise;
      assert.equal(result.status, 'APPLIED');
      assert.deepEqual(transitions, ['APPLYING', 'MOCK_POST_APPLY_CONFIRMATION']);
    } finally {
      if (priorMemoryMode === undefined) delete process.env.FORCE_MEMORY_DB;
      else process.env.FORCE_MEMORY_DB = priorMemoryMode;
      await rm(directory, { recursive: true, force: true });
    }
  });
});
