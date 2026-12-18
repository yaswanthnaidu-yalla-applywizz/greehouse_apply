import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RunBindings } from '../src/mcp/runBindings.js';

const runId = '123e4567-e89b-42d3-a456-426614174000';
const field = {
  fieldId: 'f-1', name: 'work authorization', label: 'Are you authorized?', type: 'select',
  isRequired: true, options: ['No', 'Yes'], pageId: 'page-1', occurrenceId: 'occurrence-1',
};
const context = { companyName: 'Example', jobTitle: 'Engineer' };

function observed(bindings: RunBindings, revision: number, fields = [field], pageId = 'page-1') {
  return bindings.observe({ runId, revision, pageId, fields, jobContext: context });
}

function grant(bindings: RunBindings, revision = 1, value = 'Yes') {
  return bindings.createQaConfirmation({ runId, revision, pageId: 'page-1', occurrenceId: field.occurrenceId, value });
}

test('QA confirmation is rejected after the registered choices change', () => {
  const bindings = new RunBindings();
  bindings.bind({ runId, awlId: 'AWL-fixture', url: 'https://jobs.example/apply', operatorId: 'operator-fixture' });
  observed(bindings, 1);
  const confirmation = grant(bindings);
  observed(bindings, 2, [{ ...field, options: ['No', 'Maybe'] }]);
  assert.throws(() => bindings.consumeQaConfirmation(runId, confirmation.id), /invalid, expired, or already used/);
});

test('QA confirmation is rejected when its page or occurrence is no longer registered', () => {
  const bindings = new RunBindings();
  bindings.bind({ runId, awlId: 'AWL-fixture', url: 'https://jobs.example/apply', operatorId: 'operator-fixture' });
  observed(bindings, 1);
  const confirmation = grant(bindings);
  observed(bindings, 2, [{ ...field, pageId: 'page-2' }], 'page-2');
  assert.throws(() => bindings.consumeQaConfirmation(runId, confirmation.id), /invalid, expired, or already used/);

  const occurrenceBindings = new RunBindings();
  occurrenceBindings.bind({ runId, awlId: 'AWL-fixture', url: 'https://jobs.example/apply', operatorId: 'operator-fixture' });
  observed(occurrenceBindings, 1);
  const occurrenceConfirmation = grant(occurrenceBindings);
  observed(occurrenceBindings, 2, [{ ...field, occurrenceId: 'occurrence-2' }]);
  assert.throws(() => occurrenceBindings.consumeQaConfirmation(runId, occurrenceConfirmation.id), /invalid, expired, or already used/);
});

test('QA confirmation expires after five minutes and stays single-use', () => {
  let now = 1_000;
  const bindings = new RunBindings(() => now);
  bindings.bind({ runId, awlId: 'AWL-fixture', url: 'https://jobs.example/apply', operatorId: 'operator-fixture' });
  observed(bindings, 1);
  const expired = grant(bindings);
  now += 5 * 60 * 1000;
  assert.throws(() => bindings.consumeQaConfirmation(runId, expired.id), /invalid, expired, or already used/);

  observed(bindings, 2);
  const valid = grant(bindings, 2);
  observed(bindings, 3);
  assert.equal(bindings.consumeQaConfirmation(runId, valid.id).value, 'Yes');
  assert.throws(() => bindings.consumeQaConfirmation(runId, valid.id), /invalid, expired, or already used/);
});

test('an unrelated observation revision does not invalidate the same current question', () => {
  const bindings = new RunBindings();
  bindings.bind({ runId, awlId: 'AWL-fixture', url: 'https://jobs.example/apply', operatorId: 'operator-fixture' });
  observed(bindings, 1);
  const confirmation = grant(bindings);
  observed(bindings, 2);
  assert.equal(bindings.consumeQaConfirmation(runId, confirmation.id).value, 'Yes');
});
