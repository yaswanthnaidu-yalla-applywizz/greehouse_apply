import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AnswerResolver } from '../src/resolver/answerResolver.js';
import type { ScannedField } from '../src/types/index.js';
import { readResumeCacheBeforeParse } from '../src/mcp/resumeTools.js';

test('known-only optional resolution stays blank when the candidate has no grounded value', async () => {
  const resolver = new AnswerResolver();
  const field: ScannedField = { fieldId: 'website', name: 'website', label: 'Portfolio URL', type: 'url', isRequired: false };
  const result = await resolver.resolveFormFields('AWL-fixture', [field], { companyName: 'Example', jobTitle: 'Engineer' }, {
    profile: null,
    parsedResume: null,
    qaEntries: [],
  }, { mode: 'autobots', optionalPolicy: 'known-only', readExactQaAnswer: async () => null });
  assert.equal(result[0].value, '');
  assert.equal(result[0].source, 'unresolved');
  assert.equal(result[0].resolvedByTier, null);
});

test('autobots resolution does not bypass required Tier 5 after prior tiers miss', async () => {
  const resolver = new AnswerResolver();
  const field: ScannedField = { fieldId: 'required-answer', name: 'required-answer', label: 'What is your unique professional perspective?', type: 'text', isRequired: true };
  const tierCalls: number[] = [];
  const execution = {
    mode: 'autobots',
    optionalPolicy: 'known-only',
    readExactQaAnswer: async () => { tierCalls.push(1); return null; },
    semanticSearchAdapters: {
      embedTexts: async (texts: string[]) => { tierCalls.push(3); return texts.map(() => null); },
      matchCandidateQa: async () => ({ data: [] }),
    },
    resolveRequiredTier5: async ({ fields }: { fields: ScannedField[] }) => {
      tierCalls.push(5);
      return fields.map((item) => ({ fieldId: item.fieldId, name: item.name, label: item.label, type: item.type, value: 'Fixture answer', source: 'ai' as const, resolvedByTier: 5 as const, confidence: 0.8, isRequired: true }));
    },
  };
  const result = await resolver.resolveFormFields('AWL-fixture', [field], { companyName: 'Example', jobTitle: 'Engineer' }, {
    profile: { applywizz_id: 'AWL-fixture', client_name: 'Alex Fixture' },
    parsedResume: null,
    qaEntries: [],
  }, execution);
  assert.deepEqual(tierCalls, [1, 3, 5]);
  assert.equal(result[0].value, 'Fixture answer');
  assert.equal(result[0].resolvedByTier, 5);
});

test('known-only optional mode accepts exact candidate QA evidence without enabling Tier 5', async () => {
  const resolver = new AnswerResolver();
  const field: ScannedField = { fieldId: 'website', name: 'website', label: 'Portfolio URL', type: 'url', isRequired: false };
  const result = await resolver.resolveFormFields('AWL-fixture', [field], { companyName: 'Example', jobTitle: 'Engineer' }, {
    profile: null,
    parsedResume: null,
    qaEntries: [{ applywizz_id: 'AWL-fixture', question_fingerprint: '4874eb2de63aee2e', question_label: 'Portfolio URL', field_type: 'url', value: 'https://example.test', source: 'manual' }],
  }, { mode: 'autobots', optionalPolicy: 'known-only' });
  assert.equal(result[0].value, 'https://example.test');
  assert.equal(result[0].resolvedByTier, 1);
});

test('a candidate_resume_parsed cache hit returns before the parser/profile fallback', async () => {
  let fallbackCalls = 0;
  const result = await readResumeCacheBeforeParse(
    'AWL-fixture',
    async () => 'existing parsed resume',
    async () => { fallbackCalls += 1; throw new Error('reparse must not run on a cache hit'); },
  );
  assert.equal(result, 'existing parsed resume');
  assert.equal(fallbackCalls, 0);
});
