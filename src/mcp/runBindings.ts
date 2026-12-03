import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { generateFingerprint } from '../resolver/fingerprint.js';

export type McpField = {
  fieldId: string;
  name: string;
  label: string;
  type: string;
  isRequired: boolean;
  options: string[];
  pageId: string;
  occurrenceId: string;
};

export type McpJobContext = { companyName: string; jobTitle: string };
export type RunBinding = {
  runId: string;
  modelToken: string;
  awlId: string;
  url: string;
  operatorId: string;
  revision: number;
  pageId: string;
  fields: McpField[];
  jobContext: McpJobContext;
  answers: Map<string, { candidateId: string; fingerprint: string; pageId: string; occurrenceId: string; constraintHash: string; value: string }>;
};

export type QaConfirmation = {
  id: string;
  runId: string;
  awlId: string;
  label: string;
  type: string;
  fingerprint: string;
  pageId: string;
  occurrenceId: string;
  constraintHash: string;
  value: string;
  operatorId: string;
  expiresAt: number;
  used: boolean;
};

export const DEFAULT_QA_CONFIRMATION_TTL_MS = 5 * 60 * 1000;

export function constraintHash(field: McpField): string {
  return createHash('sha256').update(JSON.stringify({
    label: field.label,
    type: field.type,
    required: field.isRequired,
    options: [...field.options].sort((left, right) => left.localeCompare(right)),
  })).digest('hex');
}

export function answerKey(input: Pick<McpField, 'label' | 'type' | 'pageId' | 'occurrenceId'> & { constraintHash: string }): string {
  return `${generateFingerprint(input.label, input.type)}:${input.pageId}:${input.occurrenceId}:${input.constraintHash}`;
}

export function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return normalized === 'localhost' || normalized === '127.0.0.1' || normalized === '::1';
}

export function constantTimeEqual(expected: string, received: string): boolean {
  const left = Buffer.from(expected);
  const right = Buffer.from(received);
  return left.length === right.length && timingSafeEqual(left, right);
}

export class RunBindings {
  private readonly runs = new Map<string, RunBinding>();
  private readonly confirmations = new Map<string, QaConfirmation>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly qaConfirmationTtlMs = DEFAULT_QA_CONFIRMATION_TTL_MS,
  ) {}

  bind(input: { runId: string; awlId: string; url: string; operatorId: string }): RunBinding {
    const existing = this.runs.get(input.runId);
    if (existing) {
      if (existing.awlId !== input.awlId || existing.url !== input.url || existing.operatorId !== input.operatorId) {
        throw new Error('Run is already bound to different candidate context.');
      }
      return existing;
    }
    const binding: RunBinding = {
      ...input,
      modelToken: randomUUID(),
      revision: -1,
      pageId: '',
      fields: [],
      jobContext: { companyName: '', jobTitle: '' },
      answers: new Map(),
    };
    this.runs.set(input.runId, binding);
    return binding;
  }

  get(runId: string): RunBinding {
    const binding = this.runs.get(runId);
    if (!binding) throw new Error('Run is not bound.');
    return binding;
  }

  getRunIdForModelToken(token: string): string | null {
    for (const binding of this.runs.values()) {
      if (constantTimeEqual(binding.modelToken, token)) return binding.runId;
    }
    return null;
  }

  observe(input: { runId: string; revision: number; pageId: string; fields: McpField[]; jobContext: McpJobContext }): RunBinding {
    const binding = this.get(input.runId);
    if (input.revision < binding.revision) throw new Error('Observation revision is stale.');
    if (input.revision === binding.revision) {
      const same = binding.pageId === input.pageId && JSON.stringify(binding.fields) === JSON.stringify(input.fields) && JSON.stringify(binding.jobContext) === JSON.stringify(input.jobContext);
      if (!same) throw new Error('Observation revision is already bound to different page data.');
      return binding;
    }
    binding.revision = input.revision;
    binding.pageId = input.pageId;
    binding.fields = input.fields;
    binding.jobContext = input.jobContext;
    return binding;
  }

  recordAnswer(input: { runId: string; revision: number; pageId: string; occurrenceId: string; value: string }): void {
    const binding = this.get(input.runId);
    if (binding.revision !== input.revision || binding.pageId !== input.pageId) throw new Error('Run answer targets a stale observation.');
    const field = binding.fields.find((item) => item.occurrenceId === input.occurrenceId);
    if (!field) throw new Error('Run answer targets an unknown field occurrence.');
    const hash = constraintHash(field);
    const fingerprint = generateFingerprint(field.label, field.type);
    binding.answers.set(answerKey({ ...field, constraintHash: hash }), {
      candidateId: binding.awlId,
      fingerprint,
      pageId: field.pageId,
      occurrenceId: field.occurrenceId,
      constraintHash: hash,
      value: input.value,
    });
  }

  createQaConfirmation(input: { runId: string; revision: number; pageId: string; occurrenceId: string; value: string }): QaConfirmation {
    const binding = this.get(input.runId);
    if (binding.revision !== input.revision || binding.pageId !== input.pageId) throw new Error('QA confirmation targets a stale observation.');
    const field = binding.fields.find((item) => item.occurrenceId === input.occurrenceId);
    if (!field) throw new Error('QA confirmation targets an unknown field occurrence.');
    const id = randomUUID();
    const confirmation: QaConfirmation = {
      id,
      runId: input.runId,
      awlId: binding.awlId,
      label: field.label,
      type: field.type,
      fingerprint: generateFingerprint(field.label, field.type),
      pageId: field.pageId,
      occurrenceId: field.occurrenceId,
      constraintHash: constraintHash(field),
      value: input.value,
      operatorId: binding.operatorId,
      expiresAt: this.now() + this.qaConfirmationTtlMs,
      used: false,
    };
    this.confirmations.set(id, confirmation);
    return confirmation;
  }

  consumeQaConfirmation(runId: string, confirmationId: string): QaConfirmation {
    const confirmation = this.confirmations.get(confirmationId);
    if (!confirmation || confirmation.runId !== runId || confirmation.used) throw new Error('QA confirmation is invalid, expired, or already used.');
    const binding = this.get(runId);
    const field = binding.fields.find((item) => item.pageId === confirmation.pageId && item.occurrenceId === confirmation.occurrenceId);
    if (
      confirmation.expiresAt <= this.now()
      || binding.awlId !== confirmation.awlId
      || binding.operatorId !== confirmation.operatorId
      || binding.pageId !== confirmation.pageId
      || !field
      || field.label !== confirmation.label
      || field.type !== confirmation.type
      || constraintHash(field) !== confirmation.constraintHash
      || (field.options.length > 0 && !field.options.some((option) => option.trim().toLowerCase() === confirmation.value.trim().toLowerCase()))
    ) {
      confirmation.used = true;
      throw new Error('QA confirmation is invalid, expired, or already used.');
    }
    confirmation.used = true;
    return confirmation;
  }

  resolveRunAnswer(binding: RunBinding, field: McpField): string | null {
    const hash = constraintHash(field);
    const answer = binding.answers.get(answerKey({ ...field, constraintHash: hash }));
    if (!answer || answer.candidateId !== binding.awlId || answer.pageId !== binding.pageId || answer.occurrenceId !== field.occurrenceId || answer.fingerprint !== generateFingerprint(field.label, field.type) || answer.constraintHash !== hash) return null;
    if (field.options.length > 0 && !field.options.some((option) => option.trim().toLowerCase() === answer.value.trim().toLowerCase())) return null;
    return answer.value;
  }
}
