export type AssistantAction = 'scan' | 'resolve' | 'apply';
export type AssistantAts = 'greenhouse' | 'ashby';
export type AssistantRunState =
  | 'awaiting_input'
  | 'scanning'
  | 'resolving'
  | 'awaiting_confirmation'
  | 'confirmation_recorded'
  | 'submitting'
  | 'awaiting_captcha'
  | 'confirmed'
  | 'unconfirmed'
  | 'failed'
  | 'cancelled';
export type AssistantRole = 'admin' | 'dev';

const assistantTransitions: Record<AssistantRunState, ReadonlySet<AssistantRunState>> = {
  awaiting_input: new Set(['scanning', 'failed', 'cancelled']),
  scanning: new Set(['resolving', 'awaiting_captcha', 'failed', 'cancelled']),
  resolving: new Set(['awaiting_confirmation', 'awaiting_captcha', 'failed', 'cancelled']),
  awaiting_confirmation: new Set(['confirmation_recorded', 'failed', 'cancelled']),
  confirmation_recorded: new Set(['submitting', 'cancelled']),
  submitting: new Set(['awaiting_captcha', 'confirmed', 'unconfirmed', 'failed', 'cancelled']),
  awaiting_captcha: new Set(['scanning', 'resolving', 'submitting', 'failed', 'cancelled']),
  confirmed: new Set(),
  unconfirmed: new Set(),
  failed: new Set(),
  cancelled: new Set(),
};

export function canTransitionAssistantRun(from: AssistantRunState, to: AssistantRunState): boolean {
  return assistantTransitions[from].has(to);
}

export function isTerminalAssistantRunState(state: AssistantRunState): boolean {
  return state === 'confirmed' || state === 'unconfirmed' || state === 'failed' || state === 'cancelled';
}

export interface AssistantRun {
  id: string;
  ownerId: string;
  ownerRole: AssistantRole;
  action: AssistantAction;
  ats: AssistantAts | null;
  url: string | null;
  awlId: string | null;
  templateSnapshot: unknown | null;
  applicationId: string | null;
  state: AssistantRunState;
  recoveryCount: number;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface AssistantRunEvent {
  id: number;
  runId: string;
  actorId: string;
  type: string;
  payload: unknown;
  createdAt: string;
}

export interface AssistantStore {
  create(input: Pick<AssistantRun, 'ownerId' | 'ownerRole' | 'action' | 'ats' | 'url' | 'awlId'>): Promise<AssistantRun>;
  get(runId: string, ownerId: string): Promise<AssistantRun | null>;
  listEvents(runId: string, ownerId: string, afterId?: number): Promise<AssistantRunEvent[] | null>;
  appendEvent(runId: string, ownerId: string, actorId: string, type: string, payload: unknown): Promise<AssistantRunEvent | null>;
  transition(runId: string, ownerId: string, expectedVersion: number, expectedState: AssistantRunState, state: AssistantRunState, event: { actorId: string; type: string; payload?: unknown }): Promise<AssistantRun | null>;
  updateProgress(runId: string, ownerId: string, expectedVersion: number, expectedState: AssistantRunState, update: { templateSnapshot?: unknown; applicationId?: string; recoveryCount?: number }, event: { actorId: string; type: string; payload?: unknown }): Promise<AssistantRun | null>;
}
