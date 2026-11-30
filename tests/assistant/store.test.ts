import test from 'node:test';
import assert from 'node:assert/strict';
import { createAssistantStore } from '../../src/assistant/store.js';
import { canTransitionAssistantRun, type AssistantRunState } from '../../src/assistant/types.js';

function fixtureClient() {
  const runs = new Map<string, any>();
  const events: any[] = [];
  let nextEventId = 1;
  const mkEvent = (runId: string, actorId: string, eventType: string, payload: unknown) => {
    const event = { id: nextEventId++, run_id: runId, actor_id: actorId, event_type: eventType, payload, created_at: new Date(0).toISOString() };
    events.push(event);
    return event;
  };
  const client: any = {
    async rpc(name: string, args: any) {
      if (name === 'assistant_create_run') {
        const id = '33333333-3333-4333-8333-333333333333';
        const row = { id, owner_id: args.p_owner_id, owner_role: args.p_owner_role, action: args.p_action, ats: args.p_ats,
          url: args.p_url, awl_id: args.p_awl_id, template_snapshot: null, application_id: null, state: 'awaiting_input',
          recovery_count: 0, version: 0, created_at: new Date(0).toISOString(), updated_at: new Date(0).toISOString() };
        runs.set(id, row);
        mkEvent(id, args.p_owner_id, 'run_created', { action: args.p_action });
        return { data: row, error: null };
      }
      if (name === 'assistant_append_event') {
        if (runs.get(args.p_run_id)?.owner_id !== args.p_owner_id) return { data: null, error: null };
        return { data: mkEvent(args.p_run_id, args.p_actor_id, args.p_event_type, args.p_payload), error: null };
      }
      if (name === 'assistant_transition_run') {
        const run = runs.get(args.p_run_id);
        if (!run || run.owner_id !== args.p_owner_id || run.version !== args.p_expected_version || run.state !== args.p_expected_state || !canTransitionAssistantRun(run.state, args.p_state)) return { data: null, error: null };
        run.state = args.p_state as AssistantRunState;
        run.version += 1;
        run.updated_at = new Date().toISOString();
        mkEvent(run.id, args.p_actor_id, args.p_event_type, args.p_payload);
        return { data: run, error: null };
      }
      if (name === 'assistant_update_progress') {
        const run = runs.get(args.p_run_id);
        if (!run || run.owner_id !== args.p_owner_id || run.version !== args.p_expected_version || run.state !== args.p_expected_state) return { data: null, error: null };
        if (args.p_recovery_count != null && (args.p_recovery_count < run.recovery_count || args.p_recovery_count > 2)) return { data: null, error: null };
        if (!run.template_snapshot && args.p_template_snapshot != null) run.template_snapshot = args.p_template_snapshot;
        run.application_id = args.p_application_id ?? run.application_id;
        run.recovery_count = args.p_recovery_count ?? run.recovery_count;
        run.version += 1;
        run.updated_at = new Date().toISOString();
        mkEvent(run.id, args.p_actor_id, args.p_event_type, args.p_payload);
        return { data: run, error: null };
      }
      throw new Error(`Unexpected RPC ${name}`);
    },
    from(table: string) {
      const filter: Record<string, unknown> = {};
      let after = 0;
      const query: any = {
        select() { return query; },
        eq(key: string, value: unknown) { filter[key] = value; return query; },
        gt(_key: string, value: number) { after = value; return query; },
        order() { return query; },
        async maybeSingle() {
          if (table === 'assistant_runs') {
            const row = runs.get(filter.id);
            return { data: row?.owner_id === filter.owner_id ? row : null, error: null };
          }
          return { data: null, error: null };
        },
        then(resolve: (value: unknown) => unknown) {
          const data = events.filter((event) => event.run_id === filter.run_id && event.id > after);
          return Promise.resolve(resolve({ data, error: null }));
        },
      };
      return query;
    },
  };
  return client;
}

test('runs and events remain readable after creating a new store instance', async () => {
  const client = fixtureClient();
  const owner = '11111111-1111-4111-8111-111111111111';
  const first = createAssistantStore(client);
  const run = await first.create({ ownerId: owner, ownerRole: 'dev', action: 'scan', ats: 'greenhouse', url: 'https://boards.greenhouse.io/example', awlId: null });
  const second = createAssistantStore(client);
  assert.equal((await second.get(run.id, owner))?.state, 'awaiting_input');
  const events = await second.listEvents(run.id, owner);
  assert.equal(events?.length, 1);
  assert.equal(events?.[0]?.type, 'run_created');
});

test('compare-and-set rejects stale transitions without an event', async () => {
  const store = createAssistantStore(fixtureClient());
  const owner = '11111111-1111-4111-8111-111111111111';
  const run = await store.create({ ownerId: owner, ownerRole: 'admin', action: 'apply', ats: null, url: null, awlId: null });
  const transitioned = await store.transition(run.id, owner, 0, 'awaiting_input', 'scanning', { actorId: owner, type: 'scan_started' });
  assert.equal(transitioned?.version, 1);
  assert.equal(await store.transition(run.id, owner, 0, 'awaiting_input', 'failed', { actorId: owner, type: 'stale_transition' }), null);
  const events = await store.listEvents(run.id, owner);
  assert.deepEqual(events?.map((event) => event.type), ['run_created', 'scan_started']);
});

test('state graph rejects jumps to submit/success and rollback from terminal states', async () => {
  const store = createAssistantStore(fixtureClient());
  const owner = '11111111-1111-4111-8111-111111111111';
  const run = await store.create({ ownerId: owner, ownerRole: 'admin', action: 'apply', ats: 'greenhouse', url: null, awlId: null });

  assert.equal(canTransitionAssistantRun('awaiting_input', 'submitting'), false);
  assert.equal(canTransitionAssistantRun('awaiting_input', 'confirmed'), false);
  await assert.rejects(store.transition(run.id, owner, 0, 'awaiting_input', 'submitting', { actorId: owner, type: 'invalid_jump' }), /Illegal assistant run transition/);
  await assert.rejects(store.transition(run.id, owner, 0, 'awaiting_input', 'confirmed', { actorId: owner, type: 'invalid_success' }), /Illegal assistant run transition/);

  let current = await store.transition(run.id, owner, 0, 'awaiting_input', 'scanning', { actorId: owner, type: 'scan_started' });
  current = await store.transition(run.id, owner, current!.version, 'scanning', 'resolving', { actorId: owner, type: 'resolved' });
  current = await store.transition(run.id, owner, current!.version, 'resolving', 'awaiting_confirmation', { actorId: owner, type: 'ready' });
  current = await store.transition(run.id, owner, current!.version, 'awaiting_confirmation', 'confirmation_recorded', { actorId: owner, type: 'confirmed_by_user' });
  current = await store.transition(run.id, owner, current!.version, 'confirmation_recorded', 'submitting', { actorId: owner, type: 'submit_started' });
  current = await store.transition(run.id, owner, current!.version, 'submitting', 'confirmed', { actorId: owner, type: 'submission_confirmed' });
  assert.equal(current?.state, 'confirmed');
  await assert.rejects(store.transition(run.id, owner, current!.version, 'confirmed', 'submitting', { actorId: owner, type: 'terminal_rollback' }), /Illegal assistant run transition/);
  const beforeTerminalProgress = await store.listEvents(run.id, owner);
  await assert.rejects(store.updateProgress(run.id, owner, current!.version, 'confirmed', { recoveryCount: 2 }, { actorId: owner, type: 'terminal_progress' }), /Cannot update progress for terminal assistant run state/);
  assert.deepEqual(await store.listEvents(run.id, owner), beforeTerminalProgress);
});

test('run and event reads return not found to a different owner', async () => {
  const store = createAssistantStore(fixtureClient());
  const owner = '11111111-1111-4111-8111-111111111111';
  const run = await store.create({ ownerId: owner, ownerRole: 'dev', action: 'scan', ats: null, url: null, awlId: null });
  assert.equal(await store.get(run.id, '22222222-2222-4222-8222-222222222222'), null);
  assert.equal(await store.listEvents(run.id, '22222222-2222-4222-8222-222222222222'), null);
});

test('progress mutation is owner, state, and version guarded and keeps the first template snapshot', async () => {
  const store = createAssistantStore(fixtureClient());
  const owner = '11111111-1111-4111-8111-111111111111';
  const run = await store.create({ ownerId: owner, ownerRole: 'dev', action: 'resolve', ats: 'ashby', url: null, awlId: 'AWL-1' });
  const first = await store.updateProgress(run.id, owner, 0, 'awaiting_input', {
    templateSnapshot: { fields: ['first'] }, applicationId: '44444444-4444-4444-8444-444444444444', recoveryCount: 1,
  }, { actorId: owner, type: 'template_captured' });
  assert.equal(first?.version, 1);
  assert.deepEqual(first?.templateSnapshot, { fields: ['first'] });
  const second = await store.updateProgress(run.id, owner, 1, 'awaiting_input', {
    templateSnapshot: { fields: ['replacement'] }, recoveryCount: 2,
  }, { actorId: owner, type: 'recovery_used' });
  assert.deepEqual(second?.templateSnapshot, { fields: ['first'] });
  assert.equal(second?.recoveryCount, 2);
  assert.equal(await store.updateProgress(run.id, owner, 1, 'awaiting_input', { recoveryCount: 3 }, { actorId: owner, type: 'invalid' }).catch(() => null), null);
  assert.equal(await store.updateProgress(run.id, owner, 2, 'scanning', { recoveryCount: 2 }, { actorId: owner, type: 'wrong_state' }), null);
  assert.deepEqual((await store.listEvents(run.id, owner))?.map((event) => event.type), ['run_created', 'template_captured', 'recovery_used']);
});
