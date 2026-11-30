import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createServer as createHttpServer } from 'node:http';
import { createAssistantRouter } from '../../src/server/routes/assistant.js';
import { createAssistantStore } from '../../src/assistant/store.js';
import { canTransitionAssistantRun, type AssistantStore } from '../../src/assistant/types.js';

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

async function withServer(run: (baseUrl: string, store: AssistantStore) => Promise<void>) {
  const store = createAssistantStore(fixtureClient() as any);
  const app = express();
  app.use(express.json());
  app.use(createAssistantRouter({
    storeFactory: () => store,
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

test('HTTP confirmation is one-time and reserves a distinct non-success state', async () => {
  await withServer(async (baseUrl, store) => {
    const owner = '11111111-1111-4111-8111-111111111111';
    const run = await store.create({ ownerId: owner, ownerRole: 'dev', action: 'apply', ats: 'greenhouse', url: null, awlId: 'AWL-1' });
    const ready = await store.transition(run.id, owner, 0, 'awaiting_input', 'scanning', { actorId: owner, type: 'scan_started' });
    const resolving = await store.transition(run.id, owner, ready!.version, 'scanning', 'resolving', { actorId: owner, type: 'resolved' });
    const awaitingConfirmation = await store.transition(run.id, owner, resolving!.version, 'resolving', 'awaiting_confirmation', { actorId: owner, type: 'ready_to_confirm' });
    const headers = { 'content-type': 'application/json', 'x-test-principal': `${owner}:dev` };
    const confirmed = await fetch(`${baseUrl}/${run.id}/confirm`, { method: 'POST', headers, body: JSON.stringify({ expectedVersion: awaitingConfirmation?.version }) });
    assert.equal(confirmed.status, 202);
    const payload = await confirmed.json() as { run: { state: string; version: number } };
    assert.equal(payload.run.state, 'confirmation_recorded');

    const duplicate = await fetch(`${baseUrl}/${run.id}/confirm`, { method: 'POST', headers, body: JSON.stringify({ expectedVersion: payload.run.version }) });
    assert.equal(duplicate.status, 409);
    assert.equal((await store.get(run.id, owner))?.state, 'confirmation_recorded');
  });
});
