import { getProfile, type ProfileRow } from '../db/profiles.js';
import { upsertReservedAnswerConfirmed, type QABankRow } from '../db/qaBank.js';
import { AnswerResolver } from '../resolver/answerResolver.js';
import { generateFingerprint } from '../resolver/fingerprint.js';
import { matchChoiceOption } from '../utils/choiceOptions.js';
import type { CandidateJobApplication, ScannedField, ScannedJobTemplate } from '../types/index.js';
import { createAssistantStore } from './store.js';
import type { AssistantAction, AssistantRole, AssistantRun, AssistantStore } from './types.js';
import { scanFreshJob, snapshotScannedJobTemplate, validateJobUrl } from './jobUrl.js';

interface WizardInput {
  action: AssistantAction;
  jobUrl?: string;
  awlId?: string;
}

interface WizardUserInput {
  jobUrl?: string;
  awlId?: string;
  fingerprint?: string;
  answer?: string;
}

interface WizardDependencies {
  ownerId: string;
  ownerRole: AssistantRole;
  store?: AssistantStore;
  scan?: (url: string) => Promise<ScannedJobTemplate>;
  validateUrl?: typeof validateJobUrl;
  loadCandidate?: (awlId: string) => Promise<ProfileRow | null>;
  resolve?: (awlId: string, template: ScannedJobTemplate) => Promise<CandidateJobApplication>;
  saveAnswer?: (entry: QABankRow, reservation: { runId: string; ownerId: string; version: number }) => Promise<void>;
  answerLease?: { leaseMs?: number; heartbeatMs?: number; resolutionTimeoutMs?: number };
}

const ANSWER_LEASE_MS = 5 * 60_000;
const ANSWER_HEARTBEAT_MS = 60_000;
const ANSWER_RESOLUTION_TIMEOUT_MS = 4 * 60_000;

function required(field: ScannedField): boolean {
  return Boolean(field.isRequired || field.required || field.is_required);
}

function unresolvedRequiredFingerprints(template: ScannedJobTemplate, application: CandidateJobApplication): string[] {
  const resolvedById = new Map(application.resolvedFields.map((field) => [field.fieldId, field]));
  return template.fields
    .filter(required)
    .filter((field) => {
      const resolved = resolvedById.get(field.fieldId);
      return !resolved || !resolved.value.trim() || resolved.source === 'unresolved' || resolved.resolvedByTier === null;
    })
    .map((field) => generateFingerprint(field.label, field.type));
}

function assertUsableResolution(awlId: string, template: ScannedJobTemplate, application: CandidateJobApplication): void {
  if (template.isExpired || !template.fields?.length) {
    throw new Error('Cannot resolve an expired job or a template with no scanned fields.');
  }
  if (
    application.status === 'EXPIRED' ||
    application.status !== 'READY_FOR_REVIEW' ||
    application.applywizzId !== awlId ||
    application.jobUrl !== template.jobUrl ||
    !Array.isArray(application.resolvedFields) ||
    application.resolvedFields.length !== template.fields.length ||
    template.fields.some((field) => !application.resolvedFields.some((resolved) => resolved.fieldId === field.fieldId))
  ) {
    throw new Error('Resolver did not return a valid application for this candidate and scanned job.');
  }
}

function requiredFieldSummaries(template: ScannedJobTemplate, application: CandidateJobApplication) {
  const resolvedById = new Map(application.resolvedFields.map((field) => [field.fieldId, field]));
  return template.fields.filter(required).map((field) => {
    const resolved = resolvedById.get(field.fieldId);
    return {
      label: field.label,
      type: field.type,
      value: resolved?.value ?? '',
      source: resolved?.source ?? 'unresolved',
    };
  });
}

async function withAnswerLease<T>(
  runId: string,
  ownerId: string,
  version: number,
  store: AssistantStore,
  policy: { leaseMs: number; heartbeatMs: number; resolutionTimeoutMs: number },
  operation: () => Promise<T>,
): Promise<T> {
  // Fencing prevents stale commits, but cannot cancel a resolver call already in flight.
  // A reclaimed retry may repeat resolver work and the idempotent QA upsert; final commit is CAS-guarded.
  let heartbeatBusy = false;
  let rejectLost!: (error: Error) => void;
  const lostLease = new Promise<never>((_resolve, reject) => { rejectLost = reject; });
  const heartbeat = setInterval(async () => {
    if (heartbeatBusy) return;
    heartbeatBusy = true;
    try {
      if (!await store.heartbeatAnswer(runId, ownerId, version)) {
        rejectLost(new Error('Answer reservation was reclaimed while resolution was running.'));
      }
    } catch (error) {
      rejectLost(error instanceof Error ? error : new Error('Could not renew the answer reservation.'));
    } finally {
      heartbeatBusy = false;
    }
  }, policy.heartbeatMs);
  heartbeat.unref?.();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const resolutionTimeoutMs = Math.min(policy.resolutionTimeoutMs, policy.leaseMs - policy.heartbeatMs);
  const timedOut = new Promise<never>((_resolve, reject) => {
    timeout = setTimeout(() => reject(new Error('Wizard resolution exceeded its answer lease window.')), resolutionTimeoutMs);
  });
  try {
    return await Promise.race([Promise.resolve().then(operation), lostLease, timedOut]);
  } finally {
    clearInterval(heartbeat);
    if (timeout) clearTimeout(timeout);
  }
}

function notFound(): Error {
  return new Error('Assistant run not found.');
}

function hideTemplate(run: AssistantRun): AssistantRun {
  return { ...run, templateSnapshot: null };
}

export function createWizardService(dependencies: WizardDependencies) {
  const store = dependencies.store ?? createAssistantStore();
  const scan = dependencies.scan ?? scanFreshJob;
  const validateUrl = dependencies.validateUrl ?? validateJobUrl;
  const loadCandidate = dependencies.loadCandidate ?? getProfile;
  const resolve = dependencies.resolve ?? ((awlId, template) => new AnswerResolver().resolveJobApplication(awlId, template));
  const saveAnswer = dependencies.saveAnswer ?? upsertReservedAnswerConfirmed;
  const answerLease = {
    leaseMs: dependencies.answerLease?.leaseMs ?? ANSWER_LEASE_MS,
    heartbeatMs: dependencies.answerLease?.heartbeatMs ?? ANSWER_HEARTBEAT_MS,
    resolutionTimeoutMs: dependencies.answerLease?.resolutionTimeoutMs ?? ANSWER_RESOLUTION_TIMEOUT_MS,
  };

  async function ownedRun(runId: string): Promise<AssistantRun> {
    const run = await store.get(runId, dependencies.ownerId);
    if (!run || run.ownerRole !== dependencies.ownerRole) throw notFound();
    return run;
  }

  async function recordFailure(run: AssistantRun, error: unknown): Promise<void> {
    const message = error instanceof Error ? error.message : 'Wizard workflow failed.';
    if (run.state === 'scanning' || run.state === 'resolving') {
      await store.transition(run.id, dependencies.ownerId, run.version, run.state, 'failed', {
        actorId: dependencies.ownerId,
        type: 'wizard_failed',
        payload: { message },
      });
    } else {
      await store.appendEvent(run.id, dependencies.ownerId, dependencies.ownerId, 'wizard_failed', { message });
    }
  }

  async function resolveRun(run: AssistantRun, template: ScannedJobTemplate): Promise<AssistantRun> {
    const awlId = run.awlId;
    if (!awlId) return run;
    if (template.isExpired || !template.fields?.length) {
      throw new Error('Cannot resolve an expired job or a template with no scanned fields.');
    }
    const profile = await loadCandidate(awlId);
    if (!profile) throw new Error(`Candidate ${awlId} was not found.`);
    const application = await resolve(awlId, template);
    assertUsableResolution(awlId, template, application);
    const unresolved = unresolvedRequiredFingerprints(template, application);
    const event = await store.appendEvent(run.id, dependencies.ownerId, dependencies.ownerId, 'resolution_ready', {
      candidateName: application.candidateName,
      awlId,
      companyName: application.companyName,
      jobTitle: application.jobTitle,
      jobUrl: template.jobUrl,
      unresolvedRequiredFingerprints: unresolved,
      requiredFields: requiredFieldSummaries(template, application),
    });
    if (!event) throw notFound();
    let current = await ownedRun(run.id);
    if (run.action === 'apply' && unresolved.length === 0 && current.state === 'resolving') {
      const transitioned = await store.transition(current.id, dependencies.ownerId, current.version, 'resolving', 'awaiting_confirmation', {
        actorId: dependencies.ownerId,
        type: 'awaiting_submission_confirmation',
        payload: { candidateName: application.candidateName, companyName: application.companyName, jobTitle: application.jobTitle },
      });
      if (!transitioned) throw new Error('Wizard run changed while preparing submission confirmation.');
      current = transitioned;
    }
    return current;
  }

  async function scanAndRun(run: AssistantRun): Promise<AssistantRun> {
    if (!run.url) throw new Error('Job URL is required.');
    const scanning = await store.transition(run.id, dependencies.ownerId, run.version, 'awaiting_input', 'scanning', {
      actorId: dependencies.ownerId, type: 'scan_started', payload: { url: run.url },
    });
    if (!scanning) throw new Error('Wizard run changed before scanning started.');
    try {
      const scanned = await scan(run.url);
      if (scanned.ats !== run.ats) throw new Error('Scanner result ATS did not match the validated job URL.');
      const template = snapshotScannedJobTemplate(scanned);
      let current = await store.updateProgress(scanning.id, dependencies.ownerId, scanning.version, 'scanning', {
        templateSnapshot: template,
      }, { actorId: dependencies.ownerId, type: 'template_ready', payload: { message: 'Scanned template is ready.', jobTitle: template.jobTitle, companyName: template.companyName } });
      if (!current) throw new Error('Wizard run changed while saving the scanned template.');
      if (run.action === 'scan') return hideTemplate(current);
      const resolving = await store.transition(current.id, dependencies.ownerId, current.version, 'scanning', 'resolving', {
        actorId: dependencies.ownerId, type: 'resolution_started', payload: { awlId: run.awlId },
      });
      if (!resolving) throw new Error('Wizard run changed before resolution started.');
      return hideTemplate(await resolveRun(resolving, template));
    } catch (error) {
      await recordFailure(await ownedRun(run.id), error);
      throw error;
    }
  }

  async function startWizardRun(input: WizardInput): Promise<AssistantRun> {
    let validated: Awaited<ReturnType<typeof validateJobUrl>> | null = null;
    if (input.jobUrl?.trim()) validated = await validateUrl(input.jobUrl);
    const run = await store.create({
      ownerId: dependencies.ownerId,
      ownerRole: dependencies.ownerRole,
      action: input.action,
      ats: validated?.ats ?? null,
      url: validated?.url ?? null,
      awlId: input.awlId?.trim() || null,
    });
    const missing = [!validated && 'job_url', input.action !== 'scan' && !input.awlId?.trim() && 'awl_id'].filter(Boolean);
    if (missing.length) {
      const event = await store.appendEvent(run.id, dependencies.ownerId, dependencies.ownerId, 'input_required', { fields: missing });
      if (!event) throw notFound();
      return hideTemplate(run);
    }
    return scanAndRun(run);
  }

  async function provideWizardInput(runId: string, input: Pick<WizardUserInput, 'jobUrl' | 'awlId'>): Promise<AssistantRun> {
    const run = await ownedRun(runId);
    if (run.state !== 'awaiting_input') throw new Error('This run is no longer accepting initial inputs.');
    const urlInput = input.jobUrl?.trim();
    const validated = urlInput ? await validateUrl(urlInput) : null;
    const awlId = input.awlId?.trim();
    if (!validated && !awlId) throw new Error('Provide a job URL or candidate ID.');
    if (validated && run.url && validated.url !== run.url) throw new Error('This run already has a different job URL.');
    if (awlId && run.awlId && awlId !== run.awlId) throw new Error('This run already has a different candidate ID.');
    const updated = await store.updateInputs(run.id, dependencies.ownerId, run.version, {
      ...(validated ? { ats: validated.ats, url: validated.url } : {}),
      ...(awlId ? { awlId } : {}),
    }, { actorId: dependencies.ownerId, type: 'input_received', payload: { hasJobUrl: Boolean(validated), hasAwlId: Boolean(awlId) } });
    if (!updated) throw new Error('Wizard run changed while saving input. Refresh and try again.');
    if (!updated.url || (updated.action !== 'scan' && !updated.awlId)) {
      const fields = [!updated.url && 'job_url', updated.action !== 'scan' && !updated.awlId && 'awl_id'].filter(Boolean);
      await store.appendEvent(updated.id, dependencies.ownerId, dependencies.ownerId, 'input_required', { fields });
      return hideTemplate(updated);
    }
    return scanAndRun(updated);
  }

  async function getRunTemplate(runId: string): Promise<ScannedJobTemplate> {
    const run = await ownedRun(runId);
    const template = run.templateSnapshot as ScannedJobTemplate | null;
    if (!template || !Array.isArray(template.fields) || typeof template.jobUrl !== 'string') {
      throw new Error('Scanned template is not ready for this run.');
    }
    return template;
  }

  async function answerWizardQuestion(runId: string, fingerprint: string, answer: string): Promise<AssistantRun> {
    let run = await ownedRun(runId);
    fingerprint = fingerprint.toLowerCase();
    const awlId = run.awlId;
    if (!awlId || !['resolving', 'awaiting_confirmation', 'answering'].includes(run.state)) {
      throw new Error('This run is not collecting required answers.');
    }
    if (!/^[0-9a-f]{16}$/i.test(fingerprint) || !answer.trim() || answer.length > 8000) {
      throw new Error('A valid question fingerprint and non-empty answer are required.');
    }
    const template = await getRunTemplate(runId);
    const field = template.fields.find((candidate) => generateFingerprint(candidate.label, candidate.type) === fingerprint);
    if (!field || !required(field)) throw new Error('Question fingerprint does not match a required field in this run.');
    const events = await store.listEvents(runId, dependencies.ownerId);
    let value = answer.trim();
    if (field.options?.length && field.optionsComplete !== false) {
      const matched = matchChoiceOption(value, field.options);
      if (!matched) throw new Error('Answer must match one of the scanned choices.');
      value = matched;
    }
    let returnState: 'resolving' | 'awaiting_confirmation';
    const reservationEvents = (events ?? []).filter((event) => event.type === 'answer_reserved' || event.type === 'answer_reclaimed');
    const reservationEvent = reservationEvents[reservationEvents.length - 1];
    if (run.state === 'answering') {
      const reservation = reservationEvent?.payload as { fingerprint?: unknown; answer?: unknown; returnState?: unknown } | undefined;
      if (reservation?.fingerprint !== fingerprint || reservation.answer !== value ||
          (reservation.returnState !== 'resolving' && reservation.returnState !== 'awaiting_confirmation')) {
        throw new Error('Another answer reservation owns this run; use its exact answer after recovery becomes available.');
      }
      returnState = reservation.returnState;
      const reclaimed = await store.reclaimAnswer(run.id, dependencies.ownerId, run.version, {
        actorId: dependencies.ownerId, type: 'answer_reclaimed',
        payload: { fingerprint, answer: value, returnState },
      });
      if (!reclaimed) throw new Error('An answer is already being processed, or its recovery lease has not expired. Retry later.');
      run = reclaimed;
    } else {
      const resolutionEvents = (events ?? []).filter((event) => event.type === 'resolution_ready');
      const resolution = resolutionEvents[resolutionEvents.length - 1];
      const unresolved = (resolution?.payload as { unresolvedRequiredFingerprints?: unknown } | undefined)?.unresolvedRequiredFingerprints;
      if (!Array.isArray(unresolved) || !unresolved.includes(fingerprint)) {
        throw new Error('This required question is not currently unresolved.');
      }
      const profile = await loadCandidate(awlId);
      if (!profile) throw new Error(`Candidate ${awlId} was not found.`);
      const previousState = run.state as 'resolving' | 'awaiting_confirmation';
      const reserved = await store.transition(run.id, dependencies.ownerId, run.version, previousState, 'answering', {
        actorId: dependencies.ownerId, type: 'answer_reserved',
        payload: { fingerprint, answer: value, returnState: previousState },
      });
      if (!reserved) throw new Error('Another answer is already being processed for this run. Retry after it completes.');
      run = reserved;
      returnState = previousState;
    }

    const reservationVersion = run.version;
    try {
      await saveAnswer({
        applywizz_id: awlId,
        question_fingerprint: fingerprint,
        question_label: field.label,
        field_type: field.type,
        value,
        source: 'manual',
      }, { runId: run.id, ownerId: dependencies.ownerId, version: reservationVersion });
    } catch (error) {
      await store.appendAnswerFailure(run.id, dependencies.ownerId, reservationVersion, dependencies.ownerId, {
        fingerprint, message: error instanceof Error ? error.message : 'Supabase write failed.',
      });
      throw error;
    }
    const refreshed = await withAnswerLease(run.id, dependencies.ownerId, reservationVersion, store, answerLease, () => resolve(awlId, template));
    assertUsableResolution(awlId, template, refreshed);
    const nextUnresolved = unresolvedRequiredFingerprints(template, refreshed);
    const resolutionPayload = {
      candidateName: refreshed.candidateName,
      awlId,
      companyName: refreshed.companyName,
      jobTitle: refreshed.jobTitle,
      jobUrl: template.jobUrl,
      unresolvedRequiredFingerprints: nextUnresolved,
      requiredFields: requiredFieldSummaries(template, refreshed),
    };
    const targetState = run.action === 'apply' && nextUnresolved.length === 0 ? 'awaiting_confirmation' : 'resolving';
    const completed = await store.completeAnswer(run.id, dependencies.ownerId, reservationVersion, targetState, {
      actorId: dependencies.ownerId,
      answerPayload: { fingerprint, value },
      resolutionPayload,
      transitionType: targetState === 'awaiting_confirmation' ? 'awaiting_submission_confirmation' : 'answer_resolution_completed',
      transitionPayload: targetState === 'awaiting_confirmation'
        ? { candidateName: refreshed.candidateName, companyName: refreshed.companyName, jobTitle: refreshed.jobTitle }
        : { fingerprint, unresolvedRequiredFingerprints: nextUnresolved, resumedFrom: returnState },
    });
    if (!completed) throw new Error('Wizard run changed while completing answer resolution.');
    return hideTemplate(completed);
  }

  return { startWizardRun, provideWizardInput, answerWizardQuestion, getRunTemplate };
}
