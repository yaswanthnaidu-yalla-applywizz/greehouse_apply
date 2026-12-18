import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildEligibilityMetric, buildTask1BaselineReport, reconcileTask1Cohort } from '../scripts/ai-agent/task1Baseline.js';
import { reconcileReadOnlyFunnel } from '../src/resolver/readOnlyBatchEvaluation.js';

describe('Task 1 evidence-labeled funnel', () => {
  it('calculates eligibility over persisted non-filtered tasks and reports filtered losses separately', () => {
    const metric = buildEligibilityMetric({ eligible: 760, persisted: 900, filtered: 100, evidence: ['matched_application_rows', 'historical_resolver_snapshot'], observedCoverage: 1 });
    assert.equal(metric.numerator, 760);
    assert.equal(metric.denominator, 800);
    assert.equal(metric.value, 0.95);
    assert.equal(metric.filteredTasks.value, 100);
    assert.equal(metric.classification, 'observed');
  });

  it('keeps unsupported historical funnel measures unknown and does not infer them from replay context', () => {
    const empty = reconcileTask1Cohort({ acceptedRuns: [], excludedRuns: [], missingArchives: [], rows: [] });
    const report = buildTask1BaselineReport(empty);
    assert.equal(report.funnel.eligibility.value, null);
    assert.equal(report.funnel.eligibility.classification, 'unknown');
    assert.equal(report.funnel.attributableAutoEnqueues.value, null);
    assert.equal(report.funnel.confirmedSubmissions.value, null);
    assert.deepEqual(report.funnel.replayEstimate.evidence, ['replay_inputs_not_supplied']);
  });

  it('projects retained tasks from deduplicated persisted statuses separately from replay creations', () => {
    const empty = reconcileTask1Cohort({ acceptedRuns: [], excludedRuns: [], missingArchives: [], rows: [] });
    const report = buildTask1BaselineReport(empty, {
      persistedTaskStatuses: [
        { identity: 'task-a', status: 'READY_FOR_REVIEW' },
        { identity: 'task-b', status: 'FILTERED_OUT' },
        { identity: 'task-a', status: 'READY_FOR_REVIEW' },
      ],
      persistedTaskStatusEvidence: ['synthetic_identity_matched_status_rows'],
    }, 'synthetic');
    assert.equal(report.funnel.retainedTasks.persistedTasks.value, 2);
    assert.equal(report.funnel.retainedTasks.filteredTasks.value, 1);
    assert.equal(report.funnel.retainedTasks.value, 1);
    assert.equal(report.funnel.retainedTasks.coverage, 1);

    const replay = reconcileReadOnlyFunnel([
      { applywizzId: 'candidate-a', jobUrl: 'job-a', taskId: 'new-a', assignmentOrdinal: 0, output: 'resolved', hasResolvedFields: true, filtered: false, needsReview: false },
      { applywizzId: 'candidate-b', jobUrl: 'job-b', taskId: 'new-b', assignmentOrdinal: 1, output: 'resolved', hasResolvedFields: true, filtered: false, needsReview: false },
    ], [], true);
    assert.equal(replay.createdDenominator, 2);
    assert.notEqual(report.funnel.retainedTasks.value, replay.createdDenominator);
  });

  it('keeps the retained-task count unknown when identities or historical statuses are incomplete', () => {
    const empty = reconcileTask1Cohort({ acceptedRuns: [], excludedRuns: [], missingArchives: [], rows: [] });
    const report = buildTask1BaselineReport(empty, {
      persistedTaskStatuses: [
        { identity: 'task-a', status: 'READY_FOR_REVIEW' },
        { identity: 'task-a', status: 'FILTERED_OUT', ambiguousIdentity: true },
        { identity: 'task-b', status: null },
        { identity: null, status: 'FILTERED_OUT' },
        { identity: 'task-c', status: 'READY_FOR_REVIEW' },
      ],
    }, 'synthetic');
    assert.equal(report.funnel.retainedTasks.value, null);
    assert.equal(report.funnel.retainedTasks.classification, 'unknown');
    assert.equal(report.funnel.retainedTasks.coverage, 1 / 4);
    assert.equal(report.funnel.retainedTasks.persistedTasks.knownValue, 1);
    assert.equal(report.funnel.retainedTasks.ambiguousIdentities, 2);
    assert.equal(report.funnel.retainedTasks.missingOrConflictingStatuses, 1);
  });
});
