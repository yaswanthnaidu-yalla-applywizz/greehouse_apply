import type { SupabaseClient } from '@supabase/supabase-js';
import { getDbClient } from '../db/client.js';
import { canTransitionAssistantRun, isTerminalAssistantRunState, type AssistantRecoveryClaim, type AssistantRun, type AssistantRunState, type AssistantStore } from './types.js';

type DbRun = {
  id: string; owner_id: string; owner_role: 'admin' | 'dev'; action: AssistantRun['action'];
  ats: AssistantRun['ats']; url: string | null; awl_id: string | null; template_snapshot: unknown | null;
  application_id: string | null; state: AssistantRunState; recovery_count: number; version: number;
  created_at: string; updated_at: string;
};

function toRun(row: DbRun): AssistantRun {
  return {
    id: row.id, ownerId: row.owner_id, ownerRole: row.owner_role, action: row.action,
    ats: row.ats, url: row.url, awlId: row.awl_id, templateSnapshot: row.template_snapshot,
    applicationId: row.application_id, state: row.state, recoveryCount: row.recovery_count,
    version: row.version, createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

function fail(error: { message?: string } | null, operation: string): void {
  if (error) throw new Error(`Assistant ${operation} failed: ${error.message || 'database error'}`);
}

function rpcValue<T>(data: unknown): T | null {
  if (data == null) return null;
  if (Array.isArray(data)) {
    const row = data[0];
    if (!row || typeof row !== 'object') return null;
    const values = Object.values(row);
    return (values.length === 1 ? values[0] : row) as T;
  }
  return data as T;
}

export function createAssistantStore(client: SupabaseClient = getDbClient()): AssistantStore {
  return {
    async create(input) {
      const { data, error } = await client.rpc('assistant_create_run', {
        p_owner_id: input.ownerId, p_owner_role: input.ownerRole, p_action: input.action,
        p_ats: input.ats, p_url: input.url, p_awl_id: input.awlId,
      });
      fail(error, 'create');
      const row = rpcValue<DbRun>(data);
      if (!row) throw new Error('Assistant create failed: database returned no run.');
      return toRun(row);
    },

    async get(runId, ownerId) {
      const { data, error } = await client.from('gh_assistant_runs').select('*').eq('id', runId).eq('owner_id', ownerId).maybeSingle();
      fail(error, 'read');
      return data ? toRun(data as DbRun) : null;
    },

    async listEvents(runId, ownerId, afterId = 0) {
      const owned = await client.from('gh_assistant_runs').select('id').eq('id', runId).eq('owner_id', ownerId).maybeSingle();
      fail(owned.error, 'read');
      if (!owned.data) return null;
      const { data, error } = await client.from('gh_assistant_run_events').select('*').eq('run_id', runId).gt('id', afterId).order('id', { ascending: true });
      fail(error, 'read events');
      return (data || []).map((row: any) => ({ id: Number(row.id), runId: row.run_id, actorId: row.actor_id, type: row.event_type, payload: row.payload, createdAt: row.created_at }));
    },

    async appendEvent(runId, ownerId, actorId, type, payload) {
      const { data, error } = await client.rpc('assistant_append_event', {
        p_run_id: runId, p_owner_id: ownerId, p_actor_id: actorId, p_event_type: type, p_payload: payload,
      });
      fail(error, 'append event');
      const row = rpcValue<any>(data);
      if (!row) return null;
      return { id: Number(row.id), runId: row.run_id, actorId: row.actor_id, type: row.event_type, payload: row.payload, createdAt: row.created_at };
    },

    async transition(runId, ownerId, expectedVersion, expectedState, state, event) {
      if (!canTransitionAssistantRun(expectedState, state)) {
        throw new Error(`Illegal assistant run transition: ${expectedState} -> ${state}.`);
      }
      const { data, error } = await client.rpc('assistant_transition_run', {
        p_run_id: runId, p_owner_id: ownerId, p_expected_version: expectedVersion, p_expected_state: expectedState,
        p_state: state, p_actor_id: event.actorId, p_event_type: event.type, p_payload: event.payload ?? {},
      });
      fail(error, 'transition');
      const row = rpcValue<DbRun>(data);
      return row ? toRun(row) : null;
    },

    async reclaimAnswer(runId, ownerId, expectedVersion, event) {
      const { data, error } = await client.rpc('assistant_reclaim_answer', {
        p_run_id: runId, p_owner_id: ownerId, p_expected_version: expectedVersion,
        p_actor_id: event.actorId, p_payload: event.payload ?? {},
      });
      fail(error, 'reclaim answer');
      const row = rpcValue<DbRun>(data);
      return row ? toRun(row) : null;
    },

    async heartbeatAnswer(runId, ownerId, expectedVersion) {
      const { data, error } = await client.rpc('assistant_heartbeat_answer', {
        p_run_id: runId, p_owner_id: ownerId, p_expected_version: expectedVersion,
      });
      fail(error, 'heartbeat answer');
      return rpcValue<boolean>(data) === true;
    },

    async appendAnswerFailure(runId, ownerId, expectedVersion, actorId, payload) {
      const { data, error } = await client.rpc('assistant_append_answer_failure', {
        p_run_id: runId, p_owner_id: ownerId, p_expected_version: expectedVersion,
        p_actor_id: actorId, p_payload: payload,
      });
      fail(error, 'record answer failure');
      return rpcValue<boolean>(data) === true;
    },

    async completeAnswer(runId, ownerId, expectedVersion, state, events) {
      const { data, error } = await client.rpc('assistant_complete_answer', {
        p_run_id: runId, p_owner_id: ownerId, p_expected_version: expectedVersion, p_state: state,
        p_actor_id: events.actorId, p_answer_payload: events.answerPayload,
        p_resolution_payload: events.resolutionPayload, p_transition_type: events.transitionType,
        p_transition_payload: events.transitionPayload,
      });
      fail(error, 'complete answer');
      const row = rpcValue<DbRun>(data);
      return row ? toRun(row) : null;
    },

    async updateInputs(runId, ownerId, expectedVersion, update, event) {
      const { data, error } = await client.rpc('assistant_update_inputs', {
        p_run_id: runId, p_owner_id: ownerId, p_expected_version: expectedVersion,
        p_ats: update.ats ?? null, p_url: update.url ?? null, p_awl_id: update.awlId ?? null,
        p_actor_id: event.actorId, p_payload: event.payload ?? {},
      });
      fail(error, 'update inputs');
      const row = rpcValue<DbRun>(data);
      return row ? toRun(row) : null;
    },

    async updateProgress(runId, ownerId, expectedVersion, expectedState, update, event) {
      if (isTerminalAssistantRunState(expectedState)) {
        throw new Error(`Cannot update progress for terminal assistant run state: ${expectedState}.`);
      }
      if (update.recoveryCount != null && (!Number.isInteger(update.recoveryCount) || update.recoveryCount < 0 || update.recoveryCount > 2)) {
        throw new Error('Assistant recovery count must be an integer from 0 to 2.');
      }
      const { data, error } = await client.rpc('assistant_update_progress', {
        p_run_id: runId, p_owner_id: ownerId, p_expected_version: expectedVersion,
        p_expected_state: expectedState, p_template_snapshot: update.templateSnapshot ?? null,
        p_application_id: update.applicationId ?? null, p_recovery_count: update.recoveryCount ?? null,
        p_actor_id: event.actorId, p_event_type: event.type, p_payload: event.payload ?? {},
      });
      fail(error, 'update progress');
      const row = rpcValue<DbRun>(data);
      return row ? toRun(row) : null;
    },

    async claimRecovery(runId, ownerId, expectedVersion, actorId) {
      const { data, error } = await client.rpc('assistant_claim_submission_recovery', {
        p_run_id: runId, p_owner_id: ownerId, p_expected_version: expectedVersion, p_actor_id: actorId,
      });
      fail(error, 'claim submission recovery');
      const value = rpcValue<{ run: DbRun; claim_token: string; phase: 'inspect' | 'dispatch' }>(data);
      if (!value?.run || !value.claim_token || !['inspect', 'dispatch'].includes(value.phase)) return null;
      const claim: AssistantRecoveryClaim = { run: toRun(value.run), token: value.claim_token, phase: value.phase };
      return claim;
    },

    async beginRecoveryDispatch(runId, ownerId, expectedVersion, token) {
      const { data, error } = await client.rpc('assistant_begin_recovery_dispatch', {
        p_run_id: runId, p_owner_id: ownerId, p_expected_version: expectedVersion, p_claim_token: token,
      });
      fail(error, 'begin recovery dispatch');
      return rpcValue<boolean>(data) === true;
    },

    async isRecoveryDispatchCurrent(runId, ownerId, expectedVersion, token) {
      const { data, error } = await client.rpc('assistant_recovery_dispatch_is_current', {
        p_run_id: runId, p_owner_id: ownerId, p_expected_version: expectedVersion, p_claim_token: token,
      });
      fail(error, 'check recovery dispatch claim');
      return rpcValue<boolean>(data) === true;
    },

    async finishRecovery(runId, ownerId, expectedVersion, token, outcome, actorId, payload) {
      const { data, error } = await client.rpc('assistant_finish_submission_recovery', {
        p_run_id: runId, p_owner_id: ownerId, p_expected_version: expectedVersion,
        p_claim_token: token, p_outcome: outcome, p_actor_id: actorId, p_payload: payload,
      });
      fail(error, 'finish submission recovery');
      const row = rpcValue<DbRun>(data);
      return row ? toRun(row) : null;
    },
  };
}
