import test from 'node:test';
import assert from 'node:assert/strict';
import { createWizardSubmissionService, type WizardSubmissionTarget } from '../../src/assistant/submission.js';
import { canTransitionAssistantRun, type AssistantRun, type AssistantRunEvent, type AssistantRunState, type AssistantStore } from '../../src/assistant/types.js';

const ownerId = '11111111-1111-4111-8111-111111111111';
const runId = '33333333-3333-4333-8333-333333333333';
const target: WizardSubmissionTarget = {
  candidateName: 'Synthetic Candidate', awlId: 'AWL-TEST', companyName: 'Synthetic Co',
  jobTitle: 'Engineer', jobUrl: 'https://boards.greenhouse.io/synthetic/jobs/42',
};

function fixture() {
  const run: AssistantRun = {
    id: runId, ownerId, ownerRole: 'admin', action: 'apply', ats: 'greenhouse', url: target.jobUrl,
    awlId: target.awlId, templateSnapshot: {}, applicationId: 'synthetic-app', state: 'awaiting_confirmation',
    recoveryCount: 0, version: 4, createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(),
  };
  const events: AssistantRunEvent[] = [{ id: 1, runId, actorId: ownerId, type: 'resolution_ready', payload: target, createdAt: new Date(0).toISOString() }];
  let eventId = 2;
  let claimSequence = 0;
  let claim: { token: string; phase: 'inspect' | 'dispatch'; leaseUntil: number } | null = null;
  const store = {
    async get(id: string, actor: string) { return id === runId && actor === ownerId ? { ...run } : null; },
    async listEvents(id: string, actor: string) { return id === runId && actor === ownerId ? [...events] : null; },
    async appendEvent(id: string, actor: string, actorId: string, type: string, payload: unknown) {
      if (id !== runId || actor !== ownerId) return null;
      const event = { id: eventId++, runId, actorId, type, payload, createdAt: new Date().toISOString() };
      events.push(event); return event;
    },
    async transition(id: string, actor: string, version: number, from: AssistantRunState, to: AssistantRunState, event: { actorId: string; type: string; payload?: unknown }) {
      if (id !== runId || actor !== ownerId || run.version !== version || run.state !== from || !canTransitionAssistantRun(from, to)) return null;
      run.state = to; run.version++;
      events.push({ id: eventId++, runId, actorId: event.actorId, type: event.type, payload: event.payload ?? {}, createdAt: new Date().toISOString() });
      return { ...run };
    },
    async updateProgress(id: string, actor: string, version: number, state: AssistantRunState, update: { recoveryCount?: number }, event: { actorId: string; type: string; payload?: unknown }) {
      if (id !== runId || actor !== ownerId || run.version !== version || run.state !== state || update.recoveryCount == null || update.recoveryCount > 2) return null;
      run.recoveryCount = update.recoveryCount; run.version++;
      events.push({ id: eventId++, runId, actorId: event.actorId, type: event.type, payload: event.payload ?? {}, createdAt: new Date().toISOString() });
      return { ...run };
    },
    async claimRecovery(id: string, actor: string, version: number, actorId: string) {
      if (id !== runId || actor !== ownerId || run.version !== version || run.state !== 'submitting') return null;
      if (claim?.token && claim.leaseUntil > Date.now()) return null;
      const phase = claim?.phase ?? 'inspect';
      run.recoveryCount = Math.min(run.recoveryCount + 1, 2);
      run.version++;
      claim = { token: `claim-${++claimSequence}`, phase, leaseUntil: Date.now() + 60_000 };
      events.push({ id: eventId++, runId, actorId, type: 'submission_recovery_claimed', payload: { attempt: run.recoveryCount, phase }, createdAt: new Date().toISOString() });
      return { run: { ...run }, token: claim.token, phase };
    },
    async beginRecoveryDispatch(id: string, actor: string, version: number, token: string) {
      if (id !== runId || actor !== ownerId || run.version !== version || run.state !== 'submitting' || claim?.token !== token || claim.leaseUntil <= Date.now() || claim.phase !== 'inspect') return false;
      claim.phase = 'dispatch';
      return true;
    },
    async isRecoveryDispatchCurrent(id: string, actor: string, version: number, token: string) {
      return id === runId && actor === ownerId && run.version === version && run.state === 'submitting' &&
        claim?.token === token && claim.leaseUntil > Date.now() && claim.phase === 'dispatch';
    },
    async finishRecovery(id: string, actor: string, version: number, token: string, outcome: 'confirmed' | 'known_not_submitted' | 'uncertain', actorId: string, payload: unknown) {
      if (id !== runId || actor !== ownerId || run.version !== version || run.state !== 'submitting' || claim?.token !== token || claim.leaseUntil <= Date.now()) return null;
      if (outcome === 'confirmed') run.state = 'confirmed';
      else if (run.recoveryCount >= 2) run.state = 'unconfirmed';
      run.version++;
      if (run.state !== 'submitting' || outcome !== 'uncertain') claim = { ...claim, token: '', leaseUntil: 0 };
      events.push({ id: eventId++, runId, actorId, type: run.state === 'confirmed' ? 'submission_confirmed' : (run.state === 'unconfirmed' ? 'submission_recovery_exhausted' : 'submission_recovery_observed'), payload, createdAt: new Date().toISOString() });
      return { ...run };
    },
    expireRecoveryClaim() { if (claim) claim.leaseUntil = 0; },
  } as unknown as AssistantStore;
  return { run, events, store, expireRecoveryClaim: () => (store as any).expireRecoveryClaim() };
}

test('confirmation binds the exact candidate and job and allows one submit despite duplicate or stale confirmation', async () => {
  const { run, store } = fixture();
  let submits = 0;
  const service = createWizardSubmissionService({ ownerId, ownerRole: 'admin', store, submit: async () => {
    submits++;
    return { outcome: 'confirmed', screenshotAvailable: true };
  } });

  await assert.rejects(service.confirmWizardSubmission(runId, run.version, { ...target, jobUrl: 'https://attacker.invalid' }), /changed/);
  const duplicateRequests = await Promise.allSettled([
    service.confirmWizardSubmission(runId, run.version, target),
    service.confirmWizardSubmission(runId, run.version, target),
  ]);
  assert.equal(duplicateRequests.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(run.state, 'confirmed');
  assert.equal(submits, 1);
  await assert.rejects(service.confirmWizardSubmission(runId, run.version, target), /changed|not awaiting/);
  assert.equal(submits, 1);
});

test('confirmed submission without a screenshot remains confirmed and reports proof unavailable', async () => {
  const { run, events, store } = fixture();
  const service = createWizardSubmissionService({ ownerId, ownerRole: 'admin', store, submit: async () => ({ outcome: 'confirmed', screenshotAvailable: false }) });
  const completed = await service.confirmWizardSubmission(runId, run.version, target);
  const proof = events.slice().reverse().find((event) => event.type === 'submission_confirmed')?.payload as { screenshotAvailable: boolean; proofLink?: string };
  assert.equal(completed.state, 'confirmed');
  assert.equal(proof.screenshotAvailable, false);
  assert.equal('proofLink' in proof, false);
});

test('restart recovery retries only after an explicit known-not-submitted inspection', async () => {
  const { run, store } = fixture();
  const first = createWizardSubmissionService({ ownerId, ownerRole: 'admin', store, submit: async () => { throw new Error('connection closed after possible click'); } });
  await assert.rejects(first.confirmWizardSubmission(runId, run.version, target), /connection closed/);

  let submits = 0;
  const restarted = createWizardSubmissionService({ ownerId, ownerRole: 'admin', store,
    inspect: async () => ({ outcome: 'known_not_submitted' }),
    submit: async () => { submits++; return { outcome: 'confirmed', screenshotAvailable: true }; },
  });
  const recovered = await restarted.recoverWizardSubmission(runId);
  assert.equal(recovered.state, 'confirmed');
  assert.equal(recovered.recoveryCount, 1);
  assert.equal(submits, 1);
});

test('uncertain restart recovery never submits again and exhausts after two persisted attempts', async () => {
  const { run, store, expireRecoveryClaim } = fixture();
  let submits = 0;
  const first = createWizardSubmissionService({ ownerId, ownerRole: 'admin', store, submit: async () => { submits++; throw new Error('click outcome unknown'); } });
  await assert.rejects(first.confirmWizardSubmission(runId, run.version, target), /click outcome unknown/);
  const restarted = createWizardSubmissionService({ ownerId, ownerRole: 'admin', store,
    inspect: async () => ({ outcome: 'uncertain' }), submit: async () => { submits++; return { outcome: 'confirmed', screenshotAvailable: false }; },
  });
  assert.equal((await restarted.recoverWizardSubmission(runId)).recoveryCount, 1);
  expireRecoveryClaim();
  const terminal = await restarted.recoverWizardSubmission(runId);
  assert.equal(terminal.state, 'unconfirmed');
  assert.equal(terminal.recoveryCount, 2);
  assert.equal(submits, 1);
  await assert.rejects(restarted.recoverWizardSubmission(runId), /no interrupted/);
});

test('a second fresh-version recovery cannot inspect or submit while the first inspection lease is active', async () => {
  const { run, store } = fixture();
  const first = createWizardSubmissionService({ ownerId, ownerRole: 'admin', store, submit: async () => { throw new Error('initial click outcome unknown'); } });
  await assert.rejects(first.confirmWizardSubmission(runId, run.version, target), /initial click outcome unknown/);
  let releaseInspection!: () => void;
  let inspectionStarted!: () => void;
  const started = new Promise<void>((resolve) => { inspectionStarted = resolve; });
  const paused = new Promise<void>((resolve) => { releaseInspection = resolve; });
  let secondInspections = 0;
  let recoverySubmits = 0;
  const running = createWizardSubmissionService({ ownerId, ownerRole: 'admin', store,
    inspect: async () => { inspectionStarted(); await paused; return { outcome: 'known_not_submitted' }; },
    submit: async () => { recoverySubmits++; return { outcome: 'confirmed', screenshotAvailable: true }; },
  });
  const firstRecovery = running.recoverWizardSubmission(runId);
  await started;
  const competing = createWizardSubmissionService({ ownerId, ownerRole: 'admin', store,
    inspect: async () => { secondInspections++; return { outcome: 'known_not_submitted' }; },
    submit: async () => { recoverySubmits++; return { outcome: 'confirmed', screenshotAvailable: true }; },
  });
  await assert.rejects(competing.recoverWizardSubmission(runId), /Another recovery owns/);
  assert.equal(secondInspections, 0);
  assert.equal(recoverySubmits, 0);
  releaseInspection();
  assert.equal((await firstRecovery).state, 'confirmed');
  assert.equal(recoverySubmits, 1);
});

test('an expired recovery worker is fenced and cannot dispatch after a replacement claim', async () => {
  const { run, store, expireRecoveryClaim } = fixture();
  const first = createWizardSubmissionService({ ownerId, ownerRole: 'admin', store, submit: async () => { throw new Error('initial click outcome unknown'); } });
  await assert.rejects(first.confirmWizardSubmission(runId, run.version, target), /initial click outcome unknown/);
  let releaseInspection!: () => void;
  let inspectionStarted!: () => void;
  const started = new Promise<void>((resolve) => { inspectionStarted = resolve; });
  const paused = new Promise<void>((resolve) => { releaseInspection = resolve; });
  let dispatched = 0;
  const staleWorker = createWizardSubmissionService({ ownerId, ownerRole: 'admin', store,
    inspect: async () => { inspectionStarted(); await paused; return { outcome: 'known_not_submitted' }; },
    submit: async () => { dispatched++; return { outcome: 'confirmed', screenshotAvailable: true }; },
  });
  const staleRecovery = staleWorker.recoverWizardSubmission(runId);
  await started;
  expireRecoveryClaim();
  const restarted = createWizardSubmissionService({ ownerId, ownerRole: 'admin', store,
    inspect: async () => ({ outcome: 'known_not_submitted' }),
    submit: async () => { dispatched++; return { outcome: 'confirmed', screenshotAvailable: true }; },
  });
  assert.equal((await restarted.recoverWizardSubmission(runId)).state, 'confirmed');
  releaseInspection();
  await assert.rejects(staleRecovery, /claim expired before dispatch/);
  assert.equal(dispatched, 1);
});

test('a delayed recovery adapter must recheck its claim at the final-click boundary', async () => {
  const { run, store, expireRecoveryClaim } = fixture();
  const first = createWizardSubmissionService({ ownerId, ownerRole: 'admin', store, submit: async () => { throw new Error('initial click outcome unknown'); } });
  await assert.rejects(first.confirmWizardSubmission(runId, run.version, target), /initial click outcome unknown/);
  let releaseAdapter!: () => void;
  let adapterStarted!: () => void;
  const started = new Promise<void>((resolve) => { adapterStarted = resolve; });
  const paused = new Promise<void>((resolve) => { releaseAdapter = resolve; });
  let staleClicks = 0;
  const staleWorker = createWizardSubmissionService({ ownerId, ownerRole: 'admin', store,
    inspect: async () => ({ outcome: 'known_not_submitted' }),
    submit: async (_run, _target, assertCurrent) => {
      adapterStarted();
      await paused;
      await assertCurrent?.();
      staleClicks++;
      return { outcome: 'uncertain' };
    },
  });
  const staleRecovery = staleWorker.recoverWizardSubmission(runId);
  await started;
  expireRecoveryClaim();
  const restarted = createWizardSubmissionService({ ownerId, ownerRole: 'admin', store,
    inspect: async () => ({ outcome: 'uncertain' }),
  });
  assert.equal((await restarted.recoverWizardSubmission(runId)).state, 'unconfirmed');
  releaseAdapter();
  await assert.rejects(staleRecovery, /claim expired before the final click/);
  assert.equal(staleClicks, 0);
});

test('confirmation stays fail closed when no production submit adapter is installed', async () => {
  const { run, store } = fixture();
  const service = createWizardSubmissionService({ ownerId, ownerRole: 'admin', store });
  await assert.rejects(service.confirmWizardSubmission(runId, run.version, target), /disabled until durable submission-intent persistence is verified/);
  assert.equal(run.state, 'confirmation_recorded');
  const retry = createWizardSubmissionService({ ownerId, ownerRole: 'admin', store,
    submit: async () => ({ outcome: 'confirmed', screenshotAvailable: false }),
  });
  assert.equal((await retry.confirmWizardSubmission(runId, run.version, target)).state, 'confirmed');
});
