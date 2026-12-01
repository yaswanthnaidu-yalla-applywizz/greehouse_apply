import assert from 'node:assert/strict';
import test from 'node:test';
import type { SupabaseClient } from '@supabase/supabase-js';
import { upsertAnswerConfirmed, upsertReservedAnswerConfirmed, type QABankRow } from '../../src/db/qaBank.js';
import type { CandidateJobApplication, ScannedField, ScannedJobTemplate } from '../../src/types/index.js';
import { generateFingerprint } from '../../src/resolver/fingerprint.js';
import { createWizardService } from '../../src/assistant/wizard.js';
import { createWizardSubmissionService } from '../../src/assistant/submission.js';
import { canTransitionAssistantRun, type AssistantRun, type AssistantRunEvent, type AssistantRunState, type AssistantStore } from '../../src/assistant/types.js';
import { AnswerResolver } from '../../src/resolver/answerResolver.js';

const OWNER = '10000000-0000-4000-8000-000000000001';
const URL = 'https://boards.greenhouse.io/acme/jobs/123';
const candidate = { applywizz_id: 'AWL-TEST', client_name: 'Test Candidate' };

function makeField(): ScannedField {
  return { fieldId: 'why-us', name: 'why_us', type: 'textarea', label: 'Why Acme?', isRequired: true };
}

function makeTemplate(field = makeField()): ScannedJobTemplate {
  return { jobUrl: URL, companyName: 'Acme', jobTitle: 'Engineer', fields: [field], scannedAt: '2026-11-30T00:00:00.000Z', isExpired: false, ats: 'greenhouse' };
}

function makeApplication(template: ScannedJobTemplate, resolved: boolean): CandidateJobApplication {
  const field = template.fields[0];
  return {
    applywizzId: 'AWL-TEST', candidateName: 'Test Candidate', jobUrl: template.jobUrl,
    companyName: template.companyName, jobTitle: template.jobTitle, status: 'READY_FOR_REVIEW',
    resolvedFields: [{
      fieldId: field.fieldId, name: field.name, type: field.type, label: field.label,
      value: resolved ? 'A thoughtful answer' : '', source: resolved ? 'manual' : 'unresolved',
      resolvedByTier: resolved ? 1 : null, confidence: resolved ? 1 : 0, isRequired: true,
    }],
  };
}

class MemoryStore implements AssistantStore {
  private sequence = 0;
  reclaimAfterMs = 5 * 60_000;
  heartbeatFilter: ((version: number) => boolean) | null = null;
  readonly runs = new Map<string, AssistantRun>();
  readonly events = new Map<string, AssistantRunEvent[]>();

  async create(input: Pick<AssistantRun, 'ownerId' | 'ownerRole' | 'action' | 'ats' | 'url' | 'awlId'>): Promise<AssistantRun> {
    const id = `run-${++this.sequence}`;
    const now = new Date().toISOString();
    const run: AssistantRun = { ...input, id, templateSnapshot: null, applicationId: null, state: 'awaiting_input', recoveryCount: 0, version: 0, createdAt: now, updatedAt: now };
    this.runs.set(id, run);
    this.events.set(id, []);
    return run;
  }

  async get(runId: string, ownerId: string): Promise<AssistantRun | null> {
    const run = this.runs.get(runId);
    return run?.ownerId === ownerId ? run : null;
  }

  async listEvents(runId: string, ownerId: string, afterId = 0): Promise<AssistantRunEvent[] | null> {
    if (!await this.get(runId, ownerId)) return null;
    return (this.events.get(runId) || []).filter((event) => event.id > afterId);
  }

  async appendEvent(runId: string, ownerId: string, actorId: string, type: string, payload: unknown): Promise<AssistantRunEvent | null> {
    if (!await this.get(runId, ownerId)) return null;
    const list = this.events.get(runId)!;
    const event = { id: list.length + 1, runId, actorId, type, payload, createdAt: new Date().toISOString() };
    list.push(event);
    return event;
  }

  async transition(runId: string, ownerId: string, expectedVersion: number, expectedState: AssistantRunState, state: AssistantRunState, event: { actorId: string; type: string; payload?: unknown }): Promise<AssistantRun | null> {
    const run = await this.get(runId, ownerId);
    if (!run || run.version !== expectedVersion || run.state !== expectedState || !canTransitionAssistantRun(expectedState, state)) return null;
    const updated = { ...run, state, version: run.version + 1, updatedAt: new Date().toISOString() };
    this.runs.set(runId, updated);
    await this.appendEvent(runId, ownerId, event.actorId, event.type, event.payload ?? {});
    return updated;
  }

  async reclaimAnswer(runId: string, ownerId: string, expectedVersion: number, event: { actorId: string; type: string; payload?: unknown }): Promise<AssistantRun | null> {
    const run = await this.get(runId, ownerId);
    if (!run || run.version !== expectedVersion || run.state !== 'answering' || Date.now() - Date.parse(run.updatedAt) < this.reclaimAfterMs) return null;
    const updated = { ...run, version: run.version + 1, updatedAt: new Date().toISOString() };
    this.runs.set(runId, updated);
    await this.appendEvent(runId, ownerId, event.actorId, event.type, event.payload ?? {});
    return updated;
  }

  async heartbeatAnswer(runId: string, ownerId: string, expectedVersion: number): Promise<boolean> {
    const run = await this.get(runId, ownerId);
    if (!run || run.version !== expectedVersion || run.state !== 'answering' || this.heartbeatFilter?.(expectedVersion) === false) return false;
    this.runs.set(runId, { ...run, updatedAt: new Date().toISOString() });
    return true;
  }

  async appendAnswerFailure(runId: string, ownerId: string, expectedVersion: number, actorId: string, payload: unknown): Promise<boolean> {
    const run = await this.get(runId, ownerId);
    if (!run || run.version !== expectedVersion || run.state !== 'answering') return false;
    return Boolean(await this.appendEvent(runId, ownerId, actorId, 'answer_save_failed', payload));
  }

  async completeAnswer(runId: string, ownerId: string, expectedVersion: number, state: 'resolving' | 'awaiting_confirmation', events: { actorId: string; answerPayload: unknown; resolutionPayload: unknown; transitionType: string; transitionPayload: unknown }): Promise<AssistantRun | null> {
    const run = await this.get(runId, ownerId);
    if (!run || run.version !== expectedVersion || run.state !== 'answering' || (state === 'awaiting_confirmation' && run.action !== 'apply')) return null;
    const updated = { ...run, state, version: run.version + 1, updatedAt: new Date().toISOString() };
    this.runs.set(runId, updated);
    await this.appendEvent(runId, ownerId, events.actorId, 'answer_saved', events.answerPayload);
    await this.appendEvent(runId, ownerId, events.actorId, 'resolution_ready', events.resolutionPayload);
    await this.appendEvent(runId, ownerId, events.actorId, events.transitionType, events.transitionPayload);
    return updated;
  }

  async updateInputs(runId: string, ownerId: string, expectedVersion: number, update: { ats?: AssistantRun['ats']; url?: string; awlId?: string }, event: { actorId: string; type: string; payload?: unknown }): Promise<AssistantRun | null> {
    const run = await this.get(runId, ownerId);
    if (!run || run.version !== expectedVersion || run.state !== 'awaiting_input') return null;
    if ((update.url && run.url && update.url !== run.url) || (update.awlId && run.awlId && update.awlId !== run.awlId)) return null;
    const updated = { ...run, ats: run.ats ?? update.ats ?? null, url: run.url ?? update.url ?? null, awlId: run.awlId ?? update.awlId ?? null, version: run.version + 1, updatedAt: new Date().toISOString() };
    this.runs.set(runId, updated);
    await this.appendEvent(runId, ownerId, event.actorId, event.type, event.payload ?? {});
    return updated;
  }

  async updateProgress(runId: string, ownerId: string, expectedVersion: number, expectedState: AssistantRunState, update: { templateSnapshot?: unknown; applicationId?: string; recoveryCount?: number }, event: { actorId: string; type: string; payload?: unknown }): Promise<AssistantRun | null> {
    const run = await this.get(runId, ownerId);
    if (!run || run.version !== expectedVersion || run.state !== expectedState) return null;
    const updated = { ...run, ...update, version: run.version + 1, updatedAt: new Date().toISOString() };
    this.runs.set(runId, updated);
    await this.appendEvent(runId, ownerId, event.actorId, event.type, event.payload ?? {});
    return updated;
  }

  async claimRecovery(): Promise<null> { return null; }
  async beginRecoveryDispatch(): Promise<boolean> { return false; }
  async isRecoveryDispatchCurrent(): Promise<boolean> { return false; }
  async finishRecovery(): Promise<null> { return null; }
}

function dependencies(store: MemoryStore, overrides: Partial<Parameters<typeof createWizardService>[0]> = {}) {
  return {
    ownerId: OWNER,
    ownerRole: 'admin' as const,
    store,
    validateUrl: async () => ({ ats: 'greenhouse' as const, url: URL }),
    scan: async () => makeTemplate(),
    loadCandidate: async () => candidate,
    resolve: async (_awlId: string, template: ScannedJobTemplate) => makeApplication(template, false),
    saveAnswer: async () => {},
    ...overrides,
  };
}

test('missing URL and candidate inputs are persisted as prompts without scanning', async () => {
  const store = new MemoryStore();
  let scans = 0;
  const wizard = createWizardService(dependencies(store, { scan: async () => { scans++; return makeTemplate(); } }));
  const run = await wizard.startWizardRun({ action: 'resolve' });
  assert.equal(run.state, 'awaiting_input');
  assert.equal(scans, 0);
  const events = await store.listEvents(run.id, OWNER);
  assert.deepEqual((events?.[0].payload as { fields: string[] }).fields, ['job_url', 'awl_id']);
});

test('initial input resumes the owned run and starts its scan', async () => {
  const store = new MemoryStore();
  const wizard = createWizardService(dependencies(store));
  const run = await wizard.startWizardRun({ action: 'scan' });
  const resumed = await wizard.provideWizardInput(run.id, { jobUrl: URL });
  assert.equal(resumed.state, 'scanning');
  assert.equal(resumed.url, URL);
  assert.equal(resumed.templateSnapshot, null);
  assert.equal((await wizard.getRunTemplate(run.id)).jobUrl, URL);
});

test('fresh scan stores a private immutable template and returns it only when requested', async () => {
  const store = new MemoryStore();
  const wizard = createWizardService(dependencies(store));
  const run = await wizard.startWizardRun({ action: 'scan', jobUrl: URL });
  assert.equal(run.state, 'scanning');
  assert.equal(run.templateSnapshot, null);
  assert.equal(store.runs.get(run.id)?.templateSnapshot && Object.isFrozen(store.runs.get(run.id)!.templateSnapshot), true);
  const template = await wizard.getRunTemplate(run.id);
  assert.equal(template.jobTitle, 'Engineer');
  const events = await store.listEvents(run.id, OWNER);
  assert.equal((events?.find((event) => event.type === 'template_ready')?.payload as { message: string }).message, 'Scanned template is ready.');
});

test('real scan unavailability is returned and persisted as a failed run', async () => {
  const store = new MemoryStore();
  const wizard = createWizardService({
    ownerId: OWNER,
    ownerRole: 'admin',
    store,
    validateUrl: async () => ({ ats: 'greenhouse', url: URL }),
  });
  await assert.rejects(wizard.startWizardRun({ action: 'scan', jobUrl: URL }), /OS network boundary/);
  const run = [...store.runs.values()][0];
  assert.equal(run.state, 'failed');
  assert.equal(run.templateSnapshot, null);
});

test('resolution reuses the existing resolver seam and saves a supplied answer before resolving again', async () => {
  const store = new MemoryStore();
  const field = makeField();
  const template = makeTemplate(field);
  let saved = false;
  let resolverCalls = 0;
  const wizard = createWizardService(dependencies(store, {
    scan: async () => template,
    saveAnswer: async (entry) => { assert.equal(entry.question_fingerprint, generateFingerprint(field.label, field.type)); saved = true; },
    resolve: async (_id, scanned) => { resolverCalls++; return makeApplication(scanned, saved); },
  }));
  const run = await wizard.startWizardRun({ action: 'apply', jobUrl: URL, awlId: 'AWL-TEST' });
  assert.equal(run.state, 'resolving');
  assert.equal(resolverCalls, 1);
  assert.equal(run.templateSnapshot, null);
  const firstResolution = (await store.listEvents(run.id, OWNER))?.find((event) => event.type === 'resolution_ready');
  assert.deepEqual((firstResolution?.payload as { unresolvedRequiredFingerprints: string[] }).unresolvedRequiredFingerprints, [generateFingerprint(field.label, field.type)]);
  const fp = generateFingerprint(field.label, field.type);
  const ready = await wizard.answerWizardQuestion(run.id, fp, 'A thoughtful answer');
  assert.equal(saved, true);
  assert.equal(resolverCalls, 2);
  assert.equal(ready.state, 'awaiting_confirmation');
  const events = await store.listEvents(run.id, OWNER);
  assert.equal(events?.filter((event) => event.type === 'resolution_ready').length, 2);
  const resolutionEvents = events?.filter((event) => event.type === 'resolution_ready') ?? [];
  const finalResolution = resolutionEvents[resolutionEvents.length - 1].payload as { unresolvedRequiredFingerprints: string[]; jobUrl: string };
  assert.deepEqual(finalResolution.unresolvedRequiredFingerprints, []);
  assert.equal(finalResolution.jobUrl, URL);

  const submission = createWizardSubmissionService({ ownerId: OWNER, ownerRole: 'admin', store, submit: async (_run, target) => {
    assert.equal(target.awlId, 'AWL-TEST');
    assert.equal(target.jobUrl, URL);
    assert.equal(target.candidateName, 'Test Candidate');
    return { outcome: 'confirmed', screenshotAvailable: false };
  } });
  const confirmed = await submission.confirmWizardSubmission(run.id, ready.version, {
    candidateName: 'Test Candidate', awlId: 'AWL-TEST', companyName: 'Acme', jobTitle: 'Engineer', jobUrl: URL,
  });
  assert.equal(confirmed.state, 'confirmed');
});

test('a concurrent different answer is rejected before it can write the QA bank', async () => {
  const store = new MemoryStore();
  const field = makeField();
  let writes = 0;
  let saveStarted!: () => void;
  let releaseSave!: () => void;
  const started = new Promise<void>((resolve) => { saveStarted = resolve; });
  const blocked = new Promise<void>((resolve) => { releaseSave = resolve; });
  let saved = false;
  const wizard = createWizardService(dependencies(store, {
    scan: async () => makeTemplate(field),
    saveAnswer: async () => { writes++; saveStarted(); await blocked; saved = true; },
    resolve: async (_id, template) => makeApplication(template, saved),
  }));
  const run = await wizard.startWizardRun({ action: 'resolve', jobUrl: URL, awlId: 'AWL-TEST' });
  const fingerprint = generateFingerprint(field.label, field.type);
  const first = wizard.answerWizardQuestion(run.id, fingerprint, 'First answer');
  await started;
  await assert.rejects(wizard.answerWizardQuestion(run.id, fingerprint, 'Competing answer'), /reservation owns this run/);
  assert.equal(writes, 1);
  assert.equal(store.runs.get(run.id)?.state, 'answering');
  releaseSave();
  await first;
  assert.equal(store.runs.get(run.id)?.state, 'resolving');
});

test('stale answer reservations can be reclaimed idempotently and reject concurrent stale retries', async () => {
  const store = new MemoryStore();
  const field = makeField();
  let writes = 0;
  let releaseSave!: () => void;
  let saveStarted!: () => void;
  const blocked = new Promise<void>((resolve) => { releaseSave = resolve; });
  const started = new Promise<void>((resolve) => { saveStarted = resolve; });
  const wizard = createWizardService(dependencies(store, {
    scan: async () => makeTemplate(field),
    saveAnswer: async () => {
      writes++;
      if (writes === 1) throw new Error('temporary write failure');
      saveStarted();
      await blocked;
    },
    resolve: async (_id, template) => makeApplication(template, writes > 1),
  }));
  const run = await wizard.startWizardRun({ action: 'resolve', jobUrl: URL, awlId: 'AWL-TEST' });
  const fingerprint = generateFingerprint(field.label, field.type);
  await assert.rejects(wizard.answerWizardQuestion(run.id, fingerprint, 'Retryable answer'), /temporary write failure/);
  const reserved = store.runs.get(run.id)!;
  assert.equal(reserved.state, 'answering');
  store.runs.set(run.id, { ...reserved, updatedAt: '2000-01-01T00:00:00.000Z' });

  const recovered = wizard.answerWizardQuestion(run.id, fingerprint, 'Retryable answer');
  await started;
  await assert.rejects(wizard.answerWizardQuestion(run.id, fingerprint, 'Retryable answer'), /lease has not expired/);
  assert.equal(writes, 2);
  releaseSave();
  const completed = await recovered;
  assert.equal(completed.state, 'resolving');
  assert.equal(writes, 2);
});

test('a stale resolver cannot append events or change state after a recovered attempt commits', async () => {
  const store = new MemoryStore();
  store.reclaimAfterMs = 0;
  const field = makeField();
  let resolveCalls = 0;
  let oldResolverReady!: (application: CandidateJobApplication) => void;
  const oldResolver = new Promise<CandidateJobApplication>((resolve) => { oldResolverReady = resolve; });
  let firstResolverStarted!: () => void;
  const firstResolver = new Promise<void>((resolve) => { firstResolverStarted = resolve; });
  let firstAnswerVersion = -1;
  const wizard = createWizardService(dependencies(store, {
    scan: async () => makeTemplate(field),
    answerLease: { leaseMs: 120, heartbeatMs: 20, resolutionTimeoutMs: 90 },
    saveAnswer: async () => {},
    resolve: async (_id, template) => {
      resolveCalls++;
      if (resolveCalls === 1) return makeApplication(template, false);
      if (resolveCalls === 2) { firstResolverStarted(); return oldResolver; }
      return makeApplication(template, true);
    },
  }));
  const run = await wizard.startWizardRun({ action: 'resolve', jobUrl: URL, awlId: 'AWL-TEST' });
  const fingerprint = generateFingerprint(field.label, field.type);
  store.heartbeatFilter = (version) => version !== firstAnswerVersion;
  const staleWorker = wizard.answerWizardQuestion(run.id, fingerprint, 'Same answer');
  await firstResolver;
  firstAnswerVersion = store.runs.get(run.id)!.version;
  await assert.rejects(staleWorker, /reservation was reclaimed while resolution was running/);

  const oldRun = store.runs.get(run.id)!;
  store.runs.set(run.id, { ...oldRun, updatedAt: '2000-01-01T00:00:00.000Z' });
  store.heartbeatFilter = () => true;
  const recovered = await wizard.answerWizardQuestion(run.id, fingerprint, 'Same answer');
  assert.equal(recovered.state, 'resolving');
  assert.equal(resolveCalls, 3);
  const eventsBeforeOldResume = await store.listEvents(run.id, OWNER);
  const authoritativeCount = eventsBeforeOldResume?.length;

  oldResolverReady(makeApplication(makeTemplate(field), false));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(store.runs.get(run.id)?.state, 'resolving');
  assert.equal((await store.listEvents(run.id, OWNER))?.length, authoritativeCount);
  assert.equal((await store.listEvents(run.id, OWNER))?.filter((event) => event.type === 'resolution_ready').length, 2);
});

test('complete choice fields require a scanned choice and failed durable writes are not reported as saved', async () => {
  const store = new MemoryStore();
  const field = { ...makeField(), type: 'select' as const, options: ['Yes', 'No'] };
  const template = makeTemplate(field);
  const wizard = createWizardService(dependencies(store, {
    scan: async () => template,
    saveAnswer: async () => { throw new Error('Supabase unavailable'); },
  }));
  const run = await wizard.startWizardRun({ action: 'resolve', jobUrl: URL, awlId: 'AWL-TEST' });
  const fp = generateFingerprint(field.label, field.type);
  await assert.rejects(wizard.answerWizardQuestion(run.id, fp, 'Maybe'), /scanned choices/);
  await assert.rejects(wizard.answerWizardQuestion(run.id, fp, 'Yes'), /Supabase unavailable/);
  const events = await store.listEvents(run.id, OWNER);
  assert.equal(events?.some((event) => event.type === 'answer_saved'), false);
  assert.equal(events?.some((event) => event.type === 'answer_save_failed'), true);
});

test('apply is never ready for expired, empty, or malformed resolution results', async () => {
  for (const invalid of [
    { ...makeTemplate(), isExpired: true },
    { ...makeTemplate(), fields: [] },
  ]) {
    const store = new MemoryStore();
    const wizard = createWizardService(dependencies(store, {
      scan: async () => invalid,
      resolve: async (_id, template) => makeApplication(template, true),
    }));
    await assert.rejects(wizard.startWizardRun({ action: 'apply', jobUrl: URL, awlId: 'AWL-TEST' }), /expired job|no scanned fields/);
    assert.equal([...store.runs.values()][0].state, 'failed');
  }

  const aliasField = { ...makeField(), isRequired: false, required: true };
  const store = new MemoryStore();
  const wizard = createWizardService(dependencies(store, {
    scan: async () => makeTemplate(aliasField),
    resolve: async (_id, template) => makeApplication(template, false),
  }));
  const run = await wizard.startWizardRun({ action: 'apply', jobUrl: URL, awlId: 'AWL-TEST' });
  assert.equal(run.state, 'resolving');
  const events = await store.listEvents(run.id, OWNER);
  const aliasResolution = events?.find((event) => event.type === 'resolution_ready')?.payload as {
    unresolvedRequiredFingerprints: string[];
    requiredFields: Array<{ label: string }>;
  };
  assert.deepEqual(aliasResolution.unresolvedRequiredFingerprints, [generateFingerprint(aliasField.label, aliasField.type)]);
  assert.equal(aliasResolution.requiredFields[0].label, aliasField.label);

  const malformedStore = new MemoryStore();
  const malformedWizard = createWizardService(dependencies(malformedStore, {
    scan: async () => makeTemplate({ ...makeField(), isRequired: false }),
    resolve: async (_id, template) => ({ ...makeApplication(template, true), resolvedFields: [] }),
  }));
  await assert.rejects(malformedWizard.startWizardRun({ action: 'apply', jobUrl: URL, awlId: 'AWL-TEST' }), /valid application/);
  assert.equal([...malformedStore.runs.values()][0].state, 'failed');
});

test('candidate and job mismatches in resolver output fail the run before confirmation', async () => {
  for (const mismatch of ['candidate', 'job'] as const) {
    const store = new MemoryStore();
    const wizard = createWizardService(dependencies(store, {
      resolve: async (_id, template) => ({
        ...makeApplication(template, true),
        ...(mismatch === 'candidate' ? { applywizzId: 'AWL-OTHER' } : { jobUrl: 'https://boards.greenhouse.io/other/jobs/999' }),
      }),
    }));
    await assert.rejects(wizard.startWizardRun({ action: 'apply', jobUrl: URL, awlId: 'AWL-TEST' }), /valid application/);
    assert.equal([...store.runs.values()][0].state, 'failed');
    assert.equal([...store.runs.values()][0].state === 'awaiting_confirmation', false);
  }
});

test('run owner is checked before template or answer access', async () => {
  const store = new MemoryStore();
  const wizard = createWizardService(dependencies(store));
  const run = await wizard.startWizardRun({ action: 'scan' });
  const otherOwnerWizard = createWizardService(dependencies(store, { ownerId: '20000000-0000-4000-8000-000000000002' }));
  await assert.rejects(otherOwnerWizard.getRunTemplate(run.id), /not found/);
});

test('confirmed QA upsert requires a returned Supabase row and never falls back', async () => {
  const entry: QABankRow = {
    applywizz_id: 'AWL-TEST', question_fingerprint: '0123456789abcdef',
    question_label: 'Why Acme?', field_type: 'textarea', value: 'A thoughtful answer', source: 'manual',
  };
  let table = '';
  let conflict = '';
  const client = {
    from(name: string) {
      table = name;
      return {
        upsert(_payload: unknown, options: { onConflict: string }) { conflict = options.onConflict; return this; },
        select(_columns: string) { return this; },
        maybeSingle: async () => ({ data: { applywizz_id: entry.applywizz_id, question_fingerprint: entry.question_fingerprint }, error: null }),
      };
    },
  } as unknown as SupabaseClient;
  await upsertAnswerConfirmed(entry, client);
  assert.equal(table, 'gh_candidate_qa_bank');
  assert.equal(conflict, 'applywizz_id,question_fingerprint');

  const failedClient = {
    from() {
      return {
        upsert() { return this; },
        select() { return this; },
        maybeSingle: async () => ({ data: null, error: { message: 'write rejected' } }),
      };
    },
  } as unknown as SupabaseClient;
  await assert.rejects(upsertAnswerConfirmed(entry, failedClient), /not saved to Supabase: write rejected/);
});

test('confirmed answer is reused by the real resolver with synthetic persisted QA evidence', async () => {
  const field = { ...makeField(), label: 'What interests you about Acme?' };
  const fingerprint = generateFingerprint(field.label, field.type);
  const entry: QABankRow = {
    applywizz_id: 'AWL-TEST', question_fingerprint: fingerprint,
    question_label: field.label, field_type: field.type, value: 'The mission and team.', source: 'manual',
  };
  const durableFixture = new Map<string, QABankRow>();
  let pending: QABankRow | null = null;
  const client = {
    from() {
      return {
        upsert(payload: QABankRow) { pending = payload; return this; },
        select() { return this; },
        maybeSingle: async () => {
          if (pending) durableFixture.set(pending.question_fingerprint, pending);
          return { data: pending, error: null };
        },
      };
    },
  } as unknown as SupabaseClient;
  await upsertAnswerConfirmed(entry, client);
  const persisted = durableFixture.get(fingerprint)!;
  const profile = { ...candidate, _qaMap: new Map([[fingerprint, persisted]]) };
  const resolved = await new AnswerResolver().resolveFormFields(
    'AWL-TEST', [field], { companyName: 'Acme', jobTitle: 'Engineer', jobUrl: URL },
    { profile, parsedResume: null, qaEntries: [persisted] }, { mode: 'shadow' },
  );
  assert.equal(resolved[0].value, 'The mission and team.');
  assert.equal(resolved[0].source, 'supabase');
  assert.equal(resolved[0].resolvedByTier, 1);
});

test('QA write RPC binds answer persistence to the current run reservation version', async () => {
  const entry: QABankRow = {
    applywizz_id: 'AWL-TEST', question_fingerprint: '0123456789abcdef',
    question_label: 'Why Acme?', field_type: 'textarea', value: 'A guarded answer', source: 'manual',
  };
  let sent: Record<string, unknown> | null = null;
  const client = {
    async rpc(name: string, args: Record<string, unknown>) {
      assert.equal(name, 'assistant_save_reserved_answer');
      sent = args;
      return { data: entry, error: null };
    },
  } as unknown as SupabaseClient;
  await upsertReservedAnswerConfirmed(entry, { runId: 'run-1', ownerId: OWNER, version: 9 }, client);
  assert.equal(sent?.p_expected_version, 9);
  assert.equal(sent?.p_run_id, 'run-1');

  const staleClient = { rpc: async () => ({ data: null, error: null }) } as unknown as SupabaseClient;
  await assert.rejects(upsertReservedAnswerConfirmed(entry, { runId: 'run-1', ownerId: OWNER, version: 8 }, staleClient), /reservation was no longer current/);
});
