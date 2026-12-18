import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createServer as createHttpServer } from 'node:http';
import { createAssistantRouter } from '../../src/server/routes/assistant.js';
import { createAssistantStore } from '../../src/assistant/store.js';
import { canTransitionAssistantRun, type AssistantStore } from '../../src/assistant/types.js';
import { createWizardService } from '../../src/assistant/wizard.js';
import type { ScannedJobTemplate } from '../../src/types/index.js';
import { generateFingerprint } from '../../src/resolver/fingerprint.js';

function fixtureClient() {
  const runs = new Map<string, any>();
  const events: any[] = [];
  let nextEventId = 1;
  const addEvent = (runId: string, actorId: string, eventType: string, payload: unknown) => {
    const event = { id: nextEventId++, run_id: runId, actor_id: actorId, event_type: eventType, payload, created_at: new Date(0).toISOString() };
    events.push(event);
    return event;
  };
  return {
    async rpc(name: string, args: any) {
      if (name === 'assistant_create_run') {
        const id = '33333333-3333-4333-8333-333333333333';
        const row = { id, owner_id: args.p_owner_id, owner_role: args.p_owner_role, action: args.p_action, ats: args.p_ats,
          url: args.p_url, awl_id: args.p_awl_id, template_snapshot: null, application_id: null, state: 'awaiting_input',
          recovery_count: 0, version: 0, created_at: new Date(0).toISOString(), updated_at: new Date(0).toISOString() };
        runs.set(id, row);
        addEvent(id, args.p_owner_id, 'run_created', { action: args.p_action });
        return { data: row, error: null };
      }
      if (name === 'assistant_append_event') {
        if (runs.get(args.p_run_id)?.owner_id !== args.p_owner_id) return { data: null, error: null };
        return { data: addEvent(args.p_run_id, args.p_actor_id, args.p_event_type, args.p_payload), error: null };
      }
      if (name === 'assistant_transition_run') {
        const run = runs.get(args.p_run_id);
        if (!run || run.owner_id !== args.p_owner_id || run.version !== args.p_expected_version || run.state !== args.p_expected_state || !canTransitionAssistantRun(run.state, args.p_state)) return { data: null, error: null };
        run.state = args.p_state;
        run.version += 1;
        addEvent(run.id, args.p_actor_id, args.p_event_type, args.p_payload);
        return { data: run, error: null };
      }
      if (name === 'assistant_update_inputs') {
        const run = runs.get(args.p_run_id);
        if (!run || run.owner_id !== args.p_owner_id || run.version !== args.p_expected_version || run.state !== 'awaiting_input') return { data: null, error: null };
        if ((args.p_url && run.url && args.p_url !== run.url) || (args.p_awl_id && run.awl_id && args.p_awl_id !== run.awl_id)) return { data: null, error: null };
        run.ats = run.ats ?? args.p_ats;
        run.url = run.url ?? args.p_url;
        run.awl_id = run.awl_id ?? args.p_awl_id;
        run.version += 1;
        addEvent(run.id, args.p_actor_id, 'input_received', args.p_payload);
        return { data: run, error: null };
      }
      if (name === 'assistant_update_progress') {
        const run = runs.get(args.p_run_id);
        if (!run || run.owner_id !== args.p_owner_id || run.version !== args.p_expected_version || run.state !== args.p_expected_state) return { data: null, error: null };
        if (args.p_template_snapshot && !run.template_snapshot) run.template_snapshot = args.p_template_snapshot;
        if (args.p_application_id) run.application_id = args.p_application_id;
        if (args.p_recovery_count != null) run.recovery_count = args.p_recovery_count;
        run.version += 1;
        addEvent(run.id, args.p_actor_id, args.p_event_type, args.p_payload);
        return { data: run, error: null };
      }
      if (name === 'assistant_complete_answer') {
        const run = runs.get(args.p_run_id);
        if (!run || run.owner_id !== args.p_owner_id || run.version !== args.p_expected_version || run.state !== 'answering' || (args.p_state === 'awaiting_confirmation' && run.action !== 'apply')) return { data: null, error: null };
        run.state = args.p_state;
        run.version += 1;
        run.updated_at = new Date().toISOString();
        addEvent(run.id, args.p_actor_id, 'answer_saved', args.p_answer_payload);
        addEvent(run.id, args.p_actor_id, 'resolution_ready', args.p_resolution_payload);
        addEvent(run.id, args.p_actor_id, args.p_transition_type, args.p_transition_payload);
        return { data: run, error: null };
      }
      throw new Error(`Unexpected RPC: ${name}`);
    },
    from(table: string) {
      const filters: Record<string, unknown> = {};
      let afterId = 0;
      const query: any = {
        select() { return query; },
        eq(key: string, value: unknown) { filters[key] = value; return query; },
        gt(_key: string, value: number) { afterId = value; return query; },
        order() { return query; },
        async maybeSingle() {
          const row = runs.get(filters.id);
          return { data: row?.owner_id === filters.owner_id ? row : null, error: null };
        },
        then(resolve: (value: unknown) => unknown) {
          return Promise.resolve(resolve({ data: events.filter((event) => event.run_id === filters.run_id && event.id > afterId), error: null }));
        },
      };
      return query;
    },
  };
}

async function withServer(run: (baseUrl: string, store: AssistantStore) => Promise<void>, wizardFactory?: Parameters<typeof createAssistantRouter>[0]['wizardFactory']) {
  const store = createAssistantStore(fixtureClient() as any);
  const app = express();
  app.use(express.json());
  app.use(createAssistantRouter({
    storeFactory: () => store,
    ...(wizardFactory ? { wizardFactory } : {}),
    authenticate: (req: any, _res, next) => {
      const [id, role] = String(req.headers['x-test-principal'] || '').split(':');
      req.user = { id, role };
      next();
    },
  }));
  const server = createHttpServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected test server address.');
  try { await run(`http://127.0.0.1:${address.port}`, store); }
  finally { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
}

test('HTTP API rejects non-admin/dev roles and hides another owner run with 404', async () => {
  await withServer(async (baseUrl) => {
    const vinsmokeDenied = await fetch(`${baseUrl}/vinsmoke`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-test-principal': '11111111-1111-4111-8111-111111111111:operator' },
      body: JSON.stringify({ text: 'What happened?' }),
    });
    assert.equal(vinsmokeDenied.status, 403);

    const operatorResponse = await fetch(`${baseUrl}/`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-test-principal': '11111111-1111-4111-8111-111111111111:operator' },
      body: JSON.stringify({ action: 'scan' }),
    });
    assert.equal(operatorResponse.status, 403);

    const ownerHeaders = { 'content-type': 'application/json', 'x-test-principal': '11111111-1111-4111-8111-111111111111:admin' };
    const created = await fetch(`${baseUrl}/`, { method: 'POST', headers: ownerHeaders, body: JSON.stringify({ action: 'scan' }) });
    assert.equal(created.status, 201);
    const { run } = await created.json() as { run: { id: string } };

    const otherOwner = await fetch(`${baseUrl}/${run.id}`, {
      headers: { 'x-test-principal': '22222222-2222-4222-8222-222222222222:admin' },
    });
    assert.equal(otherOwner.status, 404);
    const ownerRead = await fetch(`${baseUrl}/${run.id}`, { headers: { 'x-test-principal': '11111111-1111-4111-8111-111111111111:admin' } });
    assert.equal(ownerRead.status, 200);
  });
});

test('proof link is returned only to the confirmed run owner', async () => {
  await withServer(async (baseUrl, store) => {
    const owner = '11111111-1111-4111-8111-111111111111';
    let run = await store.create({ ownerId: owner, ownerRole: 'admin', action: 'apply', ats: 'greenhouse', url: 'https://boards.greenhouse.io/synthetic/jobs/42', awlId: 'AWL-TEST' });
    run = (await store.transition(run.id, owner, run.version, 'awaiting_input', 'scanning', { actorId: owner, type: 'test_scan' }))!;
    run = (await store.transition(run.id, owner, run.version, 'scanning', 'resolving', { actorId: owner, type: 'test_resolve' }))!;
    run = (await store.transition(run.id, owner, run.version, 'resolving', 'awaiting_confirmation', { actorId: owner, type: 'test_ready' }))!;
    run = (await store.transition(run.id, owner, run.version, 'awaiting_confirmation', 'confirmation_recorded', { actorId: owner, type: 'test_confirmation' }))!;
    run = (await store.transition(run.id, owner, run.version, 'confirmation_recorded', 'submitting', { actorId: owner, type: 'test_submit' }))!;
    run = (await store.updateProgress(run.id, owner, run.version, 'submitting', { applicationId: '44444444-4444-4444-8444-444444444444' }, { actorId: owner, type: 'application_linked' }))!;
    run = (await store.transition(run.id, owner, run.version, 'submitting', 'confirmed', { actorId: owner, type: 'submission_confirmed', payload: { screenshotAvailable: true, proofLink: 'https://evil.invalid/steal' } }))!;

    const proof = await fetch(`${baseUrl}/${run.id}/proof`, { headers: { 'x-test-principal': `${owner}:admin` } });
    assert.equal(proof.status, 200);
    const proofUrl = (await proof.json() as { proofUrl: string }).proofUrl;
    assert.equal(proofUrl, `/api/applications/${run.applicationId}/proof-url?kind=web&jobUrl=${encodeURIComponent(run.url!)}`);
    assert.equal(proofUrl.includes('evil.invalid'), false);
    const denied = await fetch(`${baseUrl}/${run.id}/proof`, { headers: { 'x-test-principal': '22222222-2222-4222-8222-222222222222:admin' } });
    assert.equal(denied.status, 404);
  });
});

test('HTTP confirmation binds candidate and job and stays fail closed without a submission adapter', async () => {
  await withServer(async (baseUrl, store) => {
    const owner = '11111111-1111-4111-8111-111111111111';
    const target = { candidateName: 'Synthetic Candidate', awlId: 'AWL-1', companyName: 'Synthetic Co', jobTitle: 'Engineer', jobUrl: 'https://boards.greenhouse.io/synthetic/jobs/42' };
    const run = await store.create({ ownerId: owner, ownerRole: 'dev', action: 'apply', ats: 'greenhouse', url: target.jobUrl, awlId: target.awlId });
    let current = await store.transition(run.id, owner, 0, 'awaiting_input', 'scanning', { actorId: owner, type: 'scan_started' });
    current = await store.transition(run.id, owner, current!.version, 'scanning', 'resolving', { actorId: owner, type: 'resolved' });
    await store.appendEvent(run.id, owner, owner, 'resolution_ready', target);
    const awaitingConfirmation = await store.transition(run.id, owner, current!.version, 'resolving', 'awaiting_confirmation', { actorId: owner, type: 'ready_to_confirm' });
    const headers = { 'content-type': 'application/json', 'x-test-principal': `${owner}:dev` };
    const changedTarget = await fetch(`${baseUrl}/${run.id}/confirm`, { method: 'POST', headers, body: JSON.stringify({ expectedVersion: awaitingConfirmation?.version, confirmation: { ...target, jobTitle: 'Other job' } }) });
    assert.equal(changedTarget.status, 409);
    const confirmed = await fetch(`${baseUrl}/${run.id}/confirm`, { method: 'POST', headers, body: JSON.stringify({ expectedVersion: awaitingConfirmation?.version, confirmation: target }) });
    assert.equal(confirmed.status, 503);
    assert.equal((await store.get(run.id, owner))?.state, 'confirmation_recorded');
    const duplicate = await fetch(`${baseUrl}/${run.id}/confirm`, { method: 'POST', headers, body: JSON.stringify({ expectedVersion: awaitingConfirmation?.version, confirmation: target }) });
    assert.equal(duplicate.status, 409);
  });
});

test('Wizard run text remains a persisted user_input event, separate from Vinsmoke', async () => {
  await withServer(async (baseUrl, store) => {
    const owner = '11111111-1111-4111-8111-111111111111';
    const run = await store.create({ ownerId: owner, ownerRole: 'admin', action: 'scan', ats: null, url: null, awlId: null });
    const response = await fetch(`${baseUrl}/${run.id}/input`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-principal': `${owner}:admin` },
      body: JSON.stringify({ text: 'Please scan the job' }),
    });
    assert.equal(response.status, 201);
    assert.equal((await response.json() as { event: { type: string } }).event.type, 'user_input');
    const events = await store.listEvents(run.id, owner);
    assert.equal(events?.[events.length - 1]?.type, 'user_input');
  });
});

test('wizard creation, initial input, and explicit template reads use owner-scoped service routes', async () => {
  const template: ScannedJobTemplate = {
    jobUrl: 'https://boards.greenhouse.io/acme/jobs/123', companyName: 'Acme', jobTitle: 'Engineer',
    fields: [{ fieldId: 'name', name: 'name', type: 'text', label: 'Name', isRequired: true }],
    scannedAt: new Date(0).toISOString(), isExpired: false, ats: 'greenhouse',
  };
  await withServer(async (baseUrl) => {
    const owner = '11111111-1111-4111-8111-111111111111';
    const headers = { 'content-type': 'application/json', 'x-test-principal': `${owner}:admin` };
    const created = await fetch(`${baseUrl}/`, { method: 'POST', headers, body: JSON.stringify({ action: 'scan' }) });
    assert.equal(created.status, 201);
    const { run } = await created.json() as { run: { id: string; templateSnapshot: unknown } };
    assert.equal(run.templateSnapshot, null);

    const resumed = await fetch(`${baseUrl}/${run.id}/input`, { method: 'POST', headers, body: JSON.stringify({ jobUrl: template.jobUrl }) });
    assert.equal(resumed.status, 200, JSON.stringify(await resumed.clone().json()));
    const resumedRun = await resumed.json() as { run: { state: string; templateSnapshot: unknown } };
    assert.equal(resumedRun.run.state, 'scanning');
    assert.equal(resumedRun.run.templateSnapshot, null);

    const read = await fetch(`${baseUrl}/${run.id}/template`, { headers });
    assert.equal(read.status, 200);
    assert.equal((await read.json() as { template: ScannedJobTemplate }).template.jobTitle, 'Engineer');
    const denied = await fetch(`${baseUrl}/${run.id}/template`, { headers: { 'x-test-principal': '22222222-2222-4222-8222-222222222222:admin' } });
    assert.equal(denied.status, 404);

    const answerRunResponse = await fetch(`${baseUrl}/`, { method: 'POST', headers, body: JSON.stringify({ action: 'resolve', url: template.jobUrl, awlId: 'AWL-TEST' }) });
    assert.equal(answerRunResponse.status, 201);
    const { run: answerRun } = await answerRunResponse.json() as { run: { id: string; state: string } };
    assert.equal(answerRun.state, 'resolving');
    const fingerprint = generateFingerprint(template.fields[0].label, template.fields[0].type);
    const answered = await fetch(`${baseUrl}/${answerRun.id}/input`, {
      method: 'POST', headers,
      body: JSON.stringify({ fingerprint, answer: 'A synthetic candidate answer' }),
    });
    assert.equal(answered.status, 200, JSON.stringify(await answered.clone().json()));
    assert.equal((await answered.json() as { message: string }).message, 'Answer saved to the candidate QA bank.');
  }, (principal, store) => createWizardService({
    ownerId: principal.id, ownerRole: principal.role, store,
    validateUrl: async () => ({ ats: 'greenhouse', url: template.jobUrl }),
    scan: async () => template,
    loadCandidate: async () => ({ applywizz_id: 'AWL-TEST', client_name: 'Synthetic Candidate' }),
    saveAnswer: async () => {},
    resolve: async (_awlId, scanned) => ({
      applywizzId: 'AWL-TEST', candidateName: 'Synthetic Candidate', jobUrl: scanned.jobUrl,
      companyName: scanned.companyName, jobTitle: scanned.jobTitle, status: 'READY_FOR_REVIEW',
      resolvedFields: scanned.fields.map((field) => ({
        fieldId: field.fieldId, name: field.name, type: field.type, label: field.label,
        value: '', source: 'unresolved', resolvedByTier: null, confidence: 0, isRequired: true,
      })),
    }),
  }));
});

test('HTTP API returns scan unavailability and persists failure without a template', async () => {
  const url = 'https://boards.greenhouse.io/acme/jobs/123';
  await withServer(async (baseUrl) => {
    const owner = '11111111-1111-4111-8111-111111111111';
    const headers = { 'content-type': 'application/json', 'x-test-principal': `${owner}:admin` };
    const response = await fetch(`${baseUrl}/`, { method: 'POST', headers, body: JSON.stringify({ action: 'scan', url }) });
    assert.equal(response.status, 503);
    assert.match((await response.json() as { error: string }).error, /OS network boundary/);
    const stored = await fetch(`${baseUrl}/33333333-3333-4333-8333-333333333333`, { headers });
    const payload = await stored.json() as { run: { state: string; templateSnapshot: unknown } };
    assert.equal(payload.run.state, 'failed');
    assert.equal(payload.run.templateSnapshot, null);
  }, (principal, store) => createWizardService({
    ownerId: principal.id, ownerRole: principal.role, store,
    validateUrl: async () => ({ ats: 'greenhouse', url }),
  }));
});
