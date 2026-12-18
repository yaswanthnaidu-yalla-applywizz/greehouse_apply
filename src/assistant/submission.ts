import { createAssistantStore } from './store.js';
import type { AssistantRun, AssistantRunEvent, AssistantStore } from './types.js';

export interface WizardSubmissionTarget {
  candidateName: string;
  awlId: string;
  companyName: string;
  jobTitle: string;
  jobUrl: string;
}

export type WizardSubmissionObservation =
  | { outcome: 'confirmed'; screenshotAvailable: boolean }
  | { outcome: 'known_not_submitted' }
  | { outcome: 'uncertain' };

export interface WizardSubmissionDependencies {
  ownerId: string;
  ownerRole: AssistantRun['ownerRole'];
  store?: AssistantStore;
  // The recovery guard can reject a delayed adapter before its click; it does not close the DB-to-browser race.
  // Do not wire a production adapter until the final click boundary can be fenced/cancelled without that gap.
  submit?: (run: AssistantRun, target: WizardSubmissionTarget, assertRecoveryDispatchCurrent?: () => Promise<void>) => Promise<WizardSubmissionObservation>;
  inspect?: (run: AssistantRun, target: WizardSubmissionTarget) => Promise<WizardSubmissionObservation>;
}

function targetFromPayload(payload: unknown): WizardSubmissionTarget | null {
  if (!payload || typeof payload !== 'object') return null;
  const value = payload as Record<string, unknown>;
  if ([value.candidateName, value.awlId, value.companyName, value.jobTitle, value.jobUrl].some((part) => typeof part !== 'string' || !part.trim())) return null;
  return {
    candidateName: value.candidateName as string,
    awlId: value.awlId as string,
    companyName: value.companyName as string,
    jobTitle: value.jobTitle as string,
    jobUrl: value.jobUrl as string,
  };
}

function latestEvent(events: AssistantRunEvent[] | null, type: string): AssistantRunEvent | undefined {
  return events?.slice().reverse().find((event) => event.type === type);
}

function sameTarget(left: WizardSubmissionTarget, right: WizardSubmissionTarget): boolean {
  return left.candidateName === right.candidateName && left.awlId === right.awlId &&
    left.companyName === right.companyName && left.jobTitle === right.jobTitle && left.jobUrl === right.jobUrl;
}

export function createWizardSubmissionService(dependencies: WizardSubmissionDependencies) {
  const store = dependencies.store ?? createAssistantStore();

  async function ownedRun(runId: string): Promise<AssistantRun> {
    const run = await store.get(runId, dependencies.ownerId);
    if (!run || run.ownerRole !== dependencies.ownerRole) throw new Error('Assistant run not found.');
    return run;
  }

  async function confirmationTarget(run: AssistantRun): Promise<WizardSubmissionTarget> {
    if (run.action !== 'apply' || !run.awlId || !run.url) throw new Error('Apply run is missing its candidate or job.');
    const events = await store.listEvents(run.id, dependencies.ownerId);
    const resolution = latestEvent(events, 'resolution_ready');
    const target = targetFromPayload(resolution?.payload);
    if (!target || target.awlId !== run.awlId || target.jobUrl !== run.url) {
      throw new Error('Candidate and job confirmation details could not be verified.');
    }
    return target;
  }

  async function finish(run: AssistantRun, observation: WizardSubmissionObservation): Promise<AssistantRun> {
    if (observation.outcome !== 'confirmed' && run.recoveryCount < 2) {
      const event = await store.appendEvent(run.id, dependencies.ownerId, dependencies.ownerId,
        observation.outcome === 'uncertain' ? 'submission_outcome_uncertain' : 'submission_not_observed',
        { recoveryCount: run.recoveryCount, message: observation.outcome === 'uncertain' ? 'Submission could not be confirmed.' : 'Inspection found no confirmed submission.' });
      if (!event) throw new Error('Could not record submission outcome.');
      return run;
    }
    const confirmed = observation.outcome === 'confirmed';
    const payload = confirmed
      ? { outcome: 'confirmed', screenshotAvailable: observation.screenshotAvailable }
      : { outcome: 'unconfirmed', reason: observation.outcome === 'uncertain' ? 'Submission could not be confirmed.' : 'Submission was not completed.' };
    const next = await store.transition(run.id, dependencies.ownerId, run.version, 'submitting', confirmed ? 'confirmed' : 'unconfirmed', {
      actorId: dependencies.ownerId,
      type: confirmed ? 'submission_confirmed' : 'submission_unconfirmed',
      payload,
    });
    if (!next) throw new Error('Wizard run changed while recording submission outcome.');
    return next;
  }

  async function confirmWizardSubmission(runId: string, expectedVersion: number, expectedTarget: WizardSubmissionTarget): Promise<AssistantRun> {
    let run = await ownedRun(runId);
    if ((run.state !== 'awaiting_confirmation' && run.state !== 'confirmation_recorded') || run.version !== expectedVersion) {
      throw new Error('Run changed or is not awaiting confirmation.');
    }
    const target = await confirmationTarget(run);
    if (!sameTarget(target, expectedTarget)) throw new Error('Candidate or job changed; refresh before confirming.');
    let recorded = run;
    if (run.state === 'awaiting_confirmation') {
      const transition = await store.transition(run.id, dependencies.ownerId, expectedVersion, 'awaiting_confirmation', 'confirmation_recorded', {
        actorId: dependencies.ownerId,
        type: 'submission_confirmation_recorded',
        payload: { ...target, explicit: true },
      });
      if (!transition) throw new Error('Run changed before confirmation could be recorded.');
      recorded = transition;
    }
    if (!dependencies.submit) throw new Error('Live submission is disabled until durable submission-intent persistence is verified.');
    run = await store.transition(recorded.id, dependencies.ownerId, recorded.version, 'confirmation_recorded', 'submitting', {
      actorId: dependencies.ownerId,
      type: 'submission_started',
      payload: { awlId: target.awlId, jobUrl: target.jobUrl },
    }) as AssistantRun;
    if (!run) throw new Error('Run changed before submission could start.');
    try {
      return await finish(run, await dependencies.submit(run, target));
    } catch (error) {
      // A thrown submit call may follow a click; leave the run recoverable and never retry it here.
      await store.appendEvent(run.id, dependencies.ownerId, dependencies.ownerId, 'submission_dispatch_uncertain', {
        message: error instanceof Error ? error.message : 'Submission outcome is unknown.',
      });
      throw error;
    }
  }

  async function recoverWizardSubmission(runId: string): Promise<AssistantRun> {
    const run = await ownedRun(runId);
    if (run.state !== 'submitting') throw new Error('Run has no interrupted submission to recover.');
    if (!dependencies.inspect) throw new Error('Submission inspection is unavailable; the outcome remains unconfirmed.');
    const events = await store.listEvents(run.id, dependencies.ownerId);
    const confirmation = latestEvent(events, 'submission_confirmation_recorded');
    const target = targetFromPayload(confirmation?.payload);
    if (!target) throw new Error('Persisted candidate and job confirmation is unavailable.');
    const claim = await store.claimRecovery(run.id, dependencies.ownerId, run.version, dependencies.ownerId);
    if (!claim) throw new Error('Another recovery owns this run, or its recovery limit is exhausted; refresh before retrying.');
    let observed = await dependencies.inspect(claim.run, target);
    if (observed.outcome === 'known_not_submitted' && claim.phase === 'inspect' && dependencies.submit) {
      if (!await store.beginRecoveryDispatch(claim.run.id, dependencies.ownerId, claim.run.version, claim.token)) {
        throw new Error('Recovery claim expired before dispatch; inspect the run again.');
      }
      // The phase marker blocks later retries. This check only fences adapters delayed before the browser click.
      const assertRecoveryDispatchCurrent = async () => {
        if (!await store.isRecoveryDispatchCurrent(claim.run.id, dependencies.ownerId, claim.run.version, claim.token)) {
          throw new Error('Recovery claim expired before the final click; do not dispatch.');
        }
      };
      observed = await dependencies.submit(claim.run, target, assertRecoveryDispatchCurrent);
    } else if (observed.outcome === 'known_not_submitted' && claim.phase === 'dispatch') {
      observed = { outcome: 'uncertain' };
    }
    const completed = await store.finishRecovery(claim.run.id, dependencies.ownerId, claim.run.version, claim.token,
      observed.outcome, dependencies.ownerId, {
        attempt: claim.run.recoveryCount,
        phase: claim.phase,
        outcome: observed.outcome,
        screenshotAvailable: observed.outcome === 'confirmed' ? observed.screenshotAvailable : false,
      });
    if (!completed) throw new Error('Recovery claim expired or was replaced; stale recovery result was discarded.');
    return completed;
  }

  return { confirmWizardSubmission, recoverWizardSubmission };
}
