import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  isAttemptedStatus,
  isCohortTotalStatus,
  statusMetricsForTransition,
  summarizeApplicationCohortRows,
  type ApplicationCohortRow,
} from '../src/db/applicationStats.js';

describe('Status Accounting & Metric Exclusion Rules', () => {
  it('excludes FILTERED_OUT and EXPIRED from cohort total', () => {
    assert.strictEqual(isCohortTotalStatus('FILTERED_OUT'), false);
    assert.strictEqual(isCohortTotalStatus('EXPIRED'), false);
    assert.strictEqual(isCohortTotalStatus('READY_FOR_REVIEW'), true);
    assert.strictEqual(isCohortTotalStatus('QUEUED'), true);
    assert.strictEqual(isCohortTotalStatus('APPLYING'), true);
    assert.strictEqual(isCohortTotalStatus('APPLIED'), true);
    assert.strictEqual(isCohortTotalStatus('EMAIL_PROOF_PENDING'), true);
    assert.strictEqual(isCohortTotalStatus('FAILED'), true);
  });

  it('excludes FILTERED_OUT and EXPIRED from attempted/submitted statuses', () => {
    assert.strictEqual(isAttemptedStatus('FILTERED_OUT'), false);
    assert.strictEqual(isAttemptedStatus('EXPIRED'), false);
    assert.strictEqual(isAttemptedStatus('SKIPPED'), false);
    assert.strictEqual(isAttemptedStatus('READY_FOR_REVIEW'), false);
    assert.strictEqual(isAttemptedStatus('QUEUED'), true);
    assert.strictEqual(isAttemptedStatus('APPLYING'), true);
    assert.strictEqual(isAttemptedStatus('APPLIED'), true);
    assert.strictEqual(isAttemptedStatus('EMAIL_PROOF_PENDING'), true);
    assert.strictEqual(isAttemptedStatus('FAILED'), true);
  });

  it('does not emit submitted metric for EXPIRED or FILTERED_OUT transitions', () => {
    assert.deepStrictEqual(statusMetricsForTransition('EXPIRED'), []);
    assert.deepStrictEqual(statusMetricsForTransition('FILTERED_OUT'), []);
    assert.deepStrictEqual(statusMetricsForTransition('READY_FOR_REVIEW'), []);
    assert.deepStrictEqual(statusMetricsForTransition('QUEUED'), ['submitted']);
    assert.deepStrictEqual(statusMetricsForTransition('APPLYING'), ['submitted']);
    assert.deepStrictEqual(statusMetricsForTransition('APPLIED'), ['submitted', 'applied']);
    assert.deepStrictEqual(statusMetricsForTransition('EMAIL_PROOF_PENDING'), ['submitted', 'applied']);
    assert.deepStrictEqual(statusMetricsForTransition('FAILED'), ['submitted', 'failed']);
  });

  it('summarizes cohort rows correctly skipping EXPIRED and FILTERED_OUT from total and submitted', () => {
    const mockRows: ApplicationCohortRow[] = [
      { id: '1', applywizz_id: 'AWL-1', status: 'APPLIED', assigned_ca_email: 'ca@example.com', created_at: '2026-11-30T00:00:00Z', ats: 'greenhouse' },
      { id: '2', applywizz_id: 'AWL-1', status: 'EMAIL_PROOF_PENDING', assigned_ca_email: 'ca@example.com', created_at: '2026-11-30T00:00:00Z', ats: 'greenhouse' },
      { id: '3', applywizz_id: 'AWL-1', status: 'FAILED', assigned_ca_email: 'ca@example.com', created_at: '2026-11-30T00:00:00Z', ats: 'ashby' },
      { id: '4', applywizz_id: 'AWL-1', status: 'QUEUED', assigned_ca_email: 'ca@example.com', created_at: '2026-11-30T00:00:00Z', ats: 'ashby' },
      { id: '5', applywizz_id: 'AWL-1', status: 'READY_FOR_REVIEW', assigned_ca_email: 'ca@example.com', created_at: '2026-11-30T00:00:00Z', ats: 'greenhouse' },
      { id: '6', applywizz_id: 'AWL-1', status: 'EXPIRED', assigned_ca_email: 'ca@example.com', created_at: '2026-11-30T00:00:00Z', ats: 'greenhouse' },
      { id: '7', applywizz_id: 'AWL-1', status: 'FILTERED_OUT', assigned_ca_email: 'ca@example.com', created_at: '2026-11-30T00:00:00Z', ats: 'ashby' },
    ];

    const result = summarizeApplicationCohortRows(mockRows);

    // Total should be 5 (rows 1-5), excluding rows 6 and 7
    assert.strictEqual(result.counts.total, 5);
    // Submitted should be 4 (rows 1-4: APPLIED, EMAIL_PROOF_PENDING, FAILED, QUEUED), excluding row 5 (READY_FOR_REVIEW) and rows 6-7
    assert.strictEqual(result.counts.submitted, 4);
    // Applied should be 2 (rows 1-2)
    assert.strictEqual(result.counts.applied, 2);
    // Failed should be 1 (row 3)
    assert.strictEqual(result.counts.failed, 1);
  });
});
