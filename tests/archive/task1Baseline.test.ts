import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { loadTask1Cohort, reconcileTask1Cohort, buildTask1BaselineReport, TASK1_PRODUCTION_RUN_IDS } from '../scripts/ai-agent/task1Baseline.js';

const temp = await mkdtemp(path.join(os.tmpdir(), 'task1-baseline-'));
after(async () => rm(temp, { recursive: true, force: true }));

describe('Task 1 fixed cohort reconciliation', () => {
  it('preserves source order and membership while deduplicating cross-run task IDs', async () => {
    const csvDir = path.join(temp, 'csv');
    await mkdir(csvDir, { recursive: true });
    const runs = [];
    for (let index = 0; index < 5; index++) {
      const csvName = `input-${index}.csv`;
      const csv = index === 0
        ? 'applywizz_id,company_job_url,task_id\nCAND-A,https://boards.greenhouse.io/acme/jobs/1,task-a\nCAND-B,https://jobs.lever.co/acme/2,task-conflict\n'
        : index === 1
          ? 'applywizz_id,company_job_url,task_id\nCAND-A,https://boards.greenhouse.io/acme/jobs/1?utm_source=x,task-a\nCAND-C,https://jobs.ashbyhq.com/acme/3,\n'
          : index === 2
            ? 'applywizz_id,company_job_url,task_id\nCAND-D,https://boards.greenhouse.io/acme/jobs/4,task-conflict\n'
            : 'applywizz_id,company_job_url,task_id\nCAND-E,https://boards.greenhouse.io/acme/jobs/5,\n';
      await writeFile(path.join(temp, csvName), csv);
      runs.push({ runId: `run-${index}`, startedAt: `2026-11-${18 + index}T12:00:00+05:30`, status: 'completed', archive: { bucket: 'private', objectPath: `uploads/${index}/jobs.csv`, fileName: index < 3 ? 'shared.csv' : `jobs-${index}.csv`, uploadId: `upload-${index}`, contentSha256: createHash('sha256').update(csv).digest('hex') }, csvPath: csvName });
    }
    runs.push({ runId: 'aborted', startedAt: '2026-11-24T12:00:00+05:30', status: 'aborted', archive: { bucket: 'private', objectPath: 'aborted/jobs.csv', fileName: 'jobs.csv' }, csvPath: 'should-not-load.csv' });
    runs.push({ runId: 'outside', startedAt: '2026-11-25T00:00:00+05:30', status: 'completed', archive: { bucket: 'private', objectPath: 'outside/jobs.csv', fileName: 'jobs.csv' }, csvPath: 'should-not-load.csv' });
    const manifestPath = path.join(temp, 'manifest.json');
    await writeFile(manifestPath, JSON.stringify({ mode: 'synthetic', runs }));
    const cohort = await loadTask1Cohort(manifestPath);
    assert.equal(cohort.acceptedRuns.length, 5);
    assert.deepEqual(cohort.excludedRuns.map(({ runId }) => runId), ['aborted', 'outside']);
    assert.deepEqual(cohort.rows.map(({ runId, inputOrdinal }) => `${runId}:${inputOrdinal}`), ['run-0:1', 'run-0:2', 'run-1:1', 'run-1:2', 'run-2:1', 'run-3:1', 'run-4:1']);
    const result = reconcileTask1Cohort(cohort);
    assert.equal(result.complete, false);
    assert.equal(result.archiveComplete, true);
    assert.equal(result.sourceRows, 7);
    assert.equal(result.sameFilenameUploads, 3);
    assert.equal(result.conflictingTaskIds, 2);
    assert.equal(result.ambiguousMatches, 2);
    assert.equal(result.uniqueTasks, null);
    assert.equal(result.repeatedRows, null);
    const agreeingRepeats = reconcileTask1Cohort({ ...cohort, rows: cohort.rows.filter((row) => row.taskId !== 'task-conflict') });
    assert.equal(agreeingRepeats.ambiguousMatches, 0);
    assert.equal(agreeingRepeats.uniqueTasks, 3);
    assert.equal(agreeingRepeats.repeatedRows, 2);
    assert.equal(result.privateRows[0].candidateId, 'CAND-A');
    const report = JSON.stringify(buildTask1BaselineReport(result));
    assert.equal(report.includes('CAND-A'), false);
    assert.equal(report.includes('task-a'), false);
  });

  it('does not claim complete row or task metrics when a cohort archive is missing', async () => {
    const manifestPath = path.join(temp, 'missing.json');
    await writeFile(manifestPath, JSON.stringify({ mode: 'synthetic', runs: [{ runId: 'missing', startedAt: '2026-11-18T00:01:00+05:30', status: 'completed', archive: { bucket: 'private', objectPath: 'missing/path.csv', fileName: 'same.csv' } }] }));
    const result = reconcileTask1Cohort(await loadTask1Cohort(manifestPath));
    assert.equal(result.complete, false);
    assert.equal(result.missingArchives, 1);
    assert.equal(result.sourceRows, null);
    assert.equal(result.uniqueTasks, null);
    assert.equal(result.repeatedRows, null);
    assert.equal(buildTask1BaselineReport(result).cohort.incomingRows.classification, 'unknown');
  });

  it('rejects duplicate run IDs but allows repeated archive identity across runs and counts it once', async () => {
    const manifestPath = path.join(temp, 'duplicates.json');
    const run = { runId: 'same', startedAt: '2026-11-18T00:01:00+05:30', status: 'completed', archive: { bucket: 'private', objectPath: 'same/key.csv', fileName: 'same.csv' } };
    await writeFile(manifestPath, JSON.stringify({ mode: 'synthetic', runs: [run, { ...run, archive: { bucket: 'private', objectPath: 'other/key.csv', fileName: 'other.csv' } }] }));
    await assert.rejects(loadTask1Cohort(manifestPath), /Duplicate runId/);
    await writeFile(manifestPath, JSON.stringify({ mode: 'synthetic', runs: [run, { ...run, runId: 'different' }] }));
    const repeated = await loadTask1Cohort(manifestPath);
    assert.equal(repeated.missingArchives.length, 2);
    const withRepeatedUpload = reconcileTask1Cohort({ acceptedRuns: [run, { ...run, runId: 'different' }, ...Array.from({ length: 3 }, (_, index) => ({ ...run, runId: `other-${index}`, archive: { ...run.archive, objectPath: `other/${index}.csv` } }))], excludedRuns: [], missingArchives: [], rows: [] });
    assert.equal(withRepeatedUpload.repeatedUploads, 1);
  });

  it('allows an excluded aborted run without archive identity or CSV path', async () => {
    const manifestPath = path.join(temp, 'aborted-without-archive.json');
    await writeFile(manifestPath, JSON.stringify({ mode: 'synthetic', runs: [{ runId: 'aborted', startedAt: '2026-11-24T12:00:00+05:30', status: 'aborted' }] }));
    const cohort = await loadTask1Cohort(manifestPath);
    assert.equal(cohort.acceptedRuns.length, 0);
    assert.deepEqual(cohort.excludedRuns, [{ runId: 'aborted', reason: 'status:aborted' }]);
  });

  it('requires and verifies a SHA256 for every provided CSV archive', async () => {
    const csv = 'applywizz_id,company_job_url,task_id\nC,https://boards.greenhouse.io/acme/jobs/1,t1\n';
    const csvPath = path.join(temp, 'hashed.csv');
    await writeFile(csvPath, csv);
    const manifestPath = path.join(temp, 'hash-manifest.json');
    const run = { runId: 'hash-run', startedAt: '2026-11-18T00:01:00+05:30', status: 'completed', archive: { bucket: 'private', objectPath: 'hash/input.csv', fileName: 'input.csv', contentSha256: createHash('sha256').update(csv).digest('hex') }, csvPath: 'hashed.csv' };
    await writeFile(manifestPath, JSON.stringify({ mode: 'synthetic', runs: [run] }));
    assert.equal((await loadTask1Cohort(manifestPath)).rows.length, 1);
    await writeFile(manifestPath, JSON.stringify({ mode: 'synthetic', runs: [{ ...run, archive: { ...run.archive, contentSha256: '0'.repeat(64) } }] }));
    await assert.rejects(loadTask1Cohort(manifestPath), /SHA256 mismatch/);
  });

  it('accepts only the fixed production run IDs in production mode', async () => {
    const manifestPath = path.join(temp, 'production-ids.json');
    const runs = TASK1_PRODUCTION_RUN_IDS.map((runId, index) => ({ runId, startedAt: `2026-11-${18 + index}T12:00:00+05:30`, status: 'completed', archive: { bucket: 'csv_uploads', objectPath: `archive/${index}.csv`, fileName: `${index}.csv` } }));
    await writeFile(manifestPath, JSON.stringify({ mode: 'production', runs }));
    assert.equal((await loadTask1Cohort(manifestPath)).acceptedRuns.length, 5);
    runs[0].runId = 'not-an-approved-run';
    await writeFile(manifestPath, JSON.stringify({ mode: 'production', runs }));
    await assert.rejects(loadTask1Cohort(manifestPath), /approved five-run cohort/);
  });
});
