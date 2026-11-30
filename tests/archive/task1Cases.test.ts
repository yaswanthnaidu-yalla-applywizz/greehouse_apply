import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  task1AnswerAudit,
  task1CaseCategories,
  task1Cases,
} from '../scripts/ai-agent/task1Cases.js';

describe('Task 1 representative cases', () => {
  it('covers every required case category with explicit synthetic provenance and expected outcomes', () => {
    assert.deepEqual(
      [...new Set(task1Cases.map((example) => example.category))].sort(),
      [...task1CaseCategories].sort(),
    );

    for (const example of task1Cases) {
      assert.equal(example.provenance, 'synthetic');
      assert.ok(example.expectedForm.length > 0);
      assert.ok(example.expectedOutcome.length > 0);
      assert.ok(example.evidenceReference.length > 0);
    }
  });

  it('pins both anchor failures as reusable synthetic reproductions', () => {
    const byId = new Map(task1Cases.map((example) => [example.caseId, example]));
    assert.match(byId.get('synthetic-apply-hidden-form')?.expectedOutcome ?? '', /Continue scanning after Apply/);
    assert.match(byId.get('synthetic-optionality-mis-scan')?.expectedOutcome ?? '', /required/);
  });

  it('labels supported, unsupported, and ambiguous answer evidence separately', () => {
    assert.deepEqual(
      [...new Set(task1AnswerAudit.map((entry) => entry.support))].sort(),
      ['ambiguous', 'supported', 'unsupported'],
    );
    for (const entry of task1AnswerAudit) {
      assert.ok(task1Cases.some((example) => example.caseId === entry.caseId));
      assert.ok(entry.evidenceReference.length > 0);
    }
  });

  it('contains no candidate IDs or raw resume and CSV values', () => {
    const fixtureText = JSON.stringify({ task1Cases, task1AnswerAudit });
    assert.doesNotMatch(fixtureText, /AWL-[A-Z0-9-]+/i);
    assert.doesNotMatch(fixtureText, /(?:candidate_id|applywizz_id|resume_text|csv_row)\s*[:=]/i);
  });
});
