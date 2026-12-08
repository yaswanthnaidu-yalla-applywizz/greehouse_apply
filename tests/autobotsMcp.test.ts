import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { z } from 'zod';
import { startGreenhouseMcp } from '../src/mcp/server.js';

let server: Awaited<ReturnType<typeof startGreenhouseMcp>>;
let client: Client;
let otherModelToken = '';
let candidateReads = 0;
let resolvedFor: string[] = [];
let qaWrites = 0;
const coordinatorToken = 'coordinator-test-token';
const runId = '123e4567-e89b-42d3-a456-426614174000';
const otherRunId = '123e4567-e89b-42d3-a456-426614174001';
let modelToken = '';
const jobContext = { companyName: 'Example', jobTitle: 'Engineer' };
const observedFields = [{ fieldId: 'f-1', name: 'portfolio', label: 'Portfolio URL', type: 'select', isRequired: false, options: ['No', 'Yes'], pageId: 'page-1', occurrenceId: 'occurrence-1' }];

before(async () => {
  server = await startGreenhouseMcp({
    host: '127.0.0.1',
    port: 0,
    coordinatorToken,
    dependencies: {
      getCandidate: async (awlId) => { candidateReads += 1; return { applywizzId: awlId, displayName: awlId === 'AWL-fixture' ? 'Alex Fixture' : awlId }; },
      resolveFields: async ({ applywizzId, fields }) => {
        resolvedFor.push(applywizzId);
        return fields.map((field) => ({
          fieldId: field.fieldId,
          value: '',
          source: 'unresolved',
          resolvedByTier: null,
          needsInput: Boolean(field.isRequired),
        }));
      },
      getResumeFile: async () => ({ buffer: Buffer.from('%PDF-fixture-bytes'), fileName: 'candidate-fixture.pdf', contentType: 'application/pdf' }),
      saveConfirmedAnswer: async () => { qaWrites += 1; },
    },
  });
  const bound = await fetch(`${server.url}/coordinator/bind_run`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${coordinatorToken}`, Origin: server.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ contractVersion: 1, runId, awlId: 'AWL-fixture', url: 'https://jobs.example/apply', operatorId: 'operator-fixture' }),
  });
  assert.equal(bound.status, 201);
  modelToken = z.object({ modelToken: z.string().min(1) }).parse(await bound.json()).modelToken;
  const observed = await fetch(`${server.url}/coordinator/observe`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${coordinatorToken}`, Origin: server.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ contractVersion: 1, runId, revision: 1, pageId: 'page-1', fields: observedFields, jobContext }),
  });
  assert.equal(observed.status, 200, await observed.text());
  const otherBound = await fetch(`${server.url}/coordinator/bind_run`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${coordinatorToken}`, Origin: server.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ contractVersion: 1, runId: otherRunId, awlId: 'AWL-other', url: 'https://jobs.example/other', operatorId: 'operator-fixture' }),
  });
  assert.equal(otherBound.status, 201);
  otherModelToken = z.object({ modelToken: z.string().min(1) }).parse(await otherBound.json()).modelToken;
  client = new Client({ name: 'autobots-fixture', version: '0.1.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${modelToken}`, Origin: server.url } },
  }));
});

after(async () => { await client?.close(); await server?.close(); });

test('model requests require authentication and cannot bind runs', async () => {
  const unauthenticated = await fetch(`${server.url}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(unauthenticated.status, 401);
  const modelBind = await fetch(`${server.url}/coordinator/bind_run`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${modelToken}`, Origin: server.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ contractVersion: 1, runId, awlId: 'AWL-other', url: 'https://other.example', operatorId: 'operator-fixture' }),
  });
  assert.equal(modelBind.status, 401);
});

test('candidate context is bound server-side and rejects cross-run or supplied candidate IDs', async () => {
  const before = candidateReads;
  const valid = await client.callTool({ name: 'candidate_context', arguments: { contractVersion: 1, runId } });
  assert.match(JSON.stringify(valid), /Alex Fixture/);
  assert.equal(candidateReads, before + 1);
  const override = await client.callTool({ name: 'candidate_context', arguments: { contractVersion: 1, runId, applywizzId: 'AWL-other' } });
  assert.equal(override.isError, true);
  const crossRun = await client.callTool({ name: 'candidate_context', arguments: { contractVersion: 1, runId: otherRunId } });
  assert.equal(crossRun.isError, true);
  assert.equal(candidateReads, before + 1);
});

test('concurrent run tokens cannot cross-read another bound candidate', async () => {
  const otherClient = new Client({ name: 'autobots-other-run', version: '0.1.0' });
  await otherClient.connect(new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${otherModelToken}`, Origin: server.url } },
  }));
  try {
    const before = candidateReads;
    const [own, other, cross] = await Promise.all([
      client.callTool({ name: 'candidate_context', arguments: { contractVersion: 1, runId } }),
      otherClient.callTool({ name: 'candidate_context', arguments: { contractVersion: 1, runId: otherRunId } }),
      client.callTool({ name: 'candidate_context', arguments: { contractVersion: 1, runId: otherRunId } }),
    ]);
    assert.match(JSON.stringify(own), /Alex Fixture/);
    assert.match(JSON.stringify(other), /AWL-other/);
    assert.equal(cross.isError, true);
    assert.equal(candidateReads, before + 2);
  } finally {
    await otherClient.close();
  }
});

test('resolve_fields passes only incremental fields and does not write QA answers', async () => {
  const result = await client.callTool({ name: 'resolve_fields', arguments: {
    contractVersion: 1,
    runId,
    observationRevision: 1,
    fields: observedFields,
    jobContext,
  } });
  const resultText = result.content.find((item) => item.type === 'text');
  if (!resultText || resultText.type !== 'text') throw new Error('Expected a text result from resolve_fields.');
  const parsed = z.object({ fields: z.array(z.object({ fingerprint: z.string(), provenance: z.string(), pageId: z.string(), occurrenceId: z.string() })) }).parse(JSON.parse(resultText.text));
  assert.match(parsed.fields[0].fingerprint, /^[a-f0-9]{16}$/);
  assert.equal(parsed.fields[0].provenance, 'unresolved');
  assert.equal(parsed.fields[0].pageId, 'page-1');
  assert.equal(parsed.fields[0].occurrenceId, 'occurrence-1');
  assert.deepEqual(resolvedFor, ['AWL-fixture']);
  assert.equal(qaWrites, 0);
});

test('run answers are coordinator-owned, occurrence-scoped, and revalidated against current choices', async () => {
  const answer = await fetch(`${server.url}/coordinator/run_answer`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${coordinatorToken}`, Origin: server.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ contractVersion: 1, runId, revision: 1, pageId: 'page-1', occurrenceId: 'occurrence-1', value: 'Yes' }),
  });
  assert.equal(answer.status, 201, await answer.text());
  const result = await client.callTool({ name: 'resolve_fields', arguments: { contractVersion: 1, runId, observationRevision: 1, fields: observedFields, jobContext } });
  const resultText = result.content.find((item) => item.type === 'text');
  if (!resultText || resultText.type !== 'text') throw new Error('Expected a text result from resolve_fields.');
  const parsed = z.object({ fields: z.array(z.object({ value: z.string().nullable(), tier: z.union([z.literal('run_answer'), z.number(), z.null()]), provenance: z.string() })) }).parse(JSON.parse(resultText.text));
  assert.equal(parsed.fields[0].value, 'Yes');
  assert.equal(parsed.fields[0].tier, 'run_answer');
  assert.equal(parsed.fields[0].provenance, 'operator_confirmed_current_run');
  const staleArgs = { contractVersion: 1, runId, observationRevision: 1, fields: observedFields, jobContext, runAnswers: [{ fieldId: 'f-1', value: 'Yes' }] };
  const modelAnswer = await client.callTool({ name: 'resolve_fields', arguments: staleArgs });
  assert.equal(modelAnswer.isError, true);
  const repeatedFields = [observedFields[0], { ...observedFields[0], fieldId: 'f-2', occurrenceId: 'occurrence-2' }];
  const observed = await fetch(`${server.url}/coordinator/observe`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${coordinatorToken}`, Origin: server.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ contractVersion: 1, runId, revision: 2, pageId: 'page-1', fields: repeatedFields, jobContext }),
  });
  assert.equal(observed.status, 200, await observed.text());
  const repeated = await client.callTool({ name: 'resolve_fields', arguments: { contractVersion: 1, runId, observationRevision: 2, fields: repeatedFields, jobContext } });
  const repeatedText = repeated.content.find((item) => item.type === 'text');
  if (!repeatedText || repeatedText.type !== 'text') throw new Error('Expected a text result from resolve_fields.');
  const repeatedResult = z.object({ fields: z.array(z.object({ fieldId: z.string(), occurrenceId: z.string(), value: z.string().nullable(), tier: z.union([z.literal('run_answer'), z.number(), z.null()]) })) }).parse(JSON.parse(repeatedText.text));
  assert.deepEqual(repeatedResult.fields.map((field) => [field.occurrenceId, field.value, field.tier]), [
    ['occurrence-1', 'Yes', 'run_answer'],
    ['occurrence-2', null, null],
  ]);
  const changedFields = [{ ...observedFields[0], options: ['No', 'Maybe'] }];
  const changedObservation = await fetch(`${server.url}/coordinator/observe`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${coordinatorToken}`, Origin: server.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ contractVersion: 1, runId, revision: 3, pageId: 'page-1', fields: changedFields, jobContext }),
  });
  assert.equal(changedObservation.status, 200, await changedObservation.text());
  const changed = await client.callTool({ name: 'resolve_fields', arguments: { contractVersion: 1, runId, observationRevision: 3, fields: changedFields, jobContext } });
  const changedText = changed.content.find((item) => item.type === 'text');
  if (!changedText || changedText.type !== 'text') throw new Error('Expected a text result from resolve_fields.');
  const changedResult = z.object({ fields: z.array(z.object({ provenance: z.string() })) }).parse(JSON.parse(changedText.text));
  assert.equal(changedResult.fields[0].provenance, 'unresolved');
});

test('resume references are authenticated, run-scoped, and single-use', async () => {
  const result = await client.callTool({ name: 'resume_reference', arguments: { contractVersion: 1, runId } });
  const resultText = result.content.find((item) => item.type === 'text');
  if (!resultText || resultText.type !== 'text') throw new Error('Expected a text result from resume_reference.');
  const reference = z.object({ available: z.boolean(), uri: z.string().url(), fileName: z.string(), contentType: z.string(), byteLength: z.number() }).parse(JSON.parse(resultText.text));
  assert.equal(reference.fileName, 'candidate-fixture.pdf');
  assert.equal(reference.contentType, 'application/pdf');
  const authorized = await fetch(reference.uri, { headers: { Authorization: `Bearer ${modelToken}`, Origin: server.url } });
  assert.equal(authorized.headers.get('content-type'), 'application/pdf');
  assert.equal(authorized.headers.get('content-disposition'), 'attachment; filename="candidate-fixture.pdf"');
  assert.deepEqual(Buffer.from(await authorized.arrayBuffer()), Buffer.from('%PDF-fixture-bytes'));
  const crossRun = await fetch(reference.uri, { headers: { Authorization: `Bearer ${otherModelToken}`, Origin: server.url } });
  assert.equal(crossRun.status, 404);
  const repeated = await fetch(reference.uri, { headers: { Authorization: `Bearer ${modelToken}`, Origin: server.url } });
  assert.equal(repeated.status, 404);
});

test('QA persistence requires a trusted single-use confirmation', async () => {
  const noConfirmation = await client.callTool({ name: 'save_confirmed_answer', arguments: { contractVersion: 1, runId, confirmationId: '123e4567-e89b-42d3-a456-426614174002' } });
  assert.equal(noConfirmation.isError, true);
  assert.equal(qaWrites, 0);
  const modelMint = await fetch(`${server.url}/coordinator/qa_confirmation`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${modelToken}`, Origin: server.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ contractVersion: 1, runId, revision: 3, pageId: 'page-1', occurrenceId: 'occurrence-1', value: 'No' }),
  });
  assert.equal(modelMint.status, 401);
  const minted = await fetch(`${server.url}/coordinator/qa_confirmation`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${coordinatorToken}`, Origin: server.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ contractVersion: 1, runId, revision: 3, pageId: 'page-1', occurrenceId: 'occurrence-1', value: 'No' }),
  });
  assert.equal(minted.status, 201);
  const confirmationId = z.object({ confirmationId: z.string().uuid() }).parse(await minted.json()).confirmationId;
  const saved = await client.callTool({ name: 'save_confirmed_answer', arguments: { contractVersion: 1, runId, confirmationId } });
  assert.notEqual(saved.isError, true);
  assert.equal(qaWrites, 1);
  const replay = await client.callTool({ name: 'save_confirmed_answer', arguments: { contractVersion: 1, runId, confirmationId } });
  assert.equal(replay.isError, true);
  assert.equal(qaWrites, 1);
});

test('health endpoint responds and non-loopback requires explicit publicBaseUrl', async () => {
  const health = await fetch(`${server.url}/health`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });
  await assert.rejects(
    () => startGreenhouseMcp({ host: '0.0.0.0', port: 0, coordinatorToken, allowNonLoopback: true }),
    /publicBaseUrl is required/,
  );
});

