import test from 'node:test';
import assert from 'node:assert/strict';
import { createAssistantModel } from '../../src/assistant/model.js';

test('local requests use Ollama llama3.1 and never call Anthropic', async () => {
  const urls: string[] = [];
  const model = createAssistantModel('local', { fetch: async (input, init) => {
    urls.push(String(input));
    const body = JSON.parse(String(init?.body));
    assert.equal(body.model, 'llama3.1');
    return new Response(JSON.stringify({ message: { content: 'local answer' } }), { status: 200 });
  } });
  assert.equal(await model.complete({ system: 's', prompt: 'p' }), 'local answer');
  assert.deepEqual(urls, ['http://127.0.0.1:11434/api/chat']);
});

test('production requests use configured Haiku on Anthropic', async () => {
  let url = '';
  const model = createAssistantModel('production', {
    productionConfig: { model: 'claude-3-5-haiku-latest', apiKey: 'test-key' },
    fetch: async (input, init) => {
      url = String(input);
      assert.equal(new Headers(init?.headers).get('x-api-key'), 'test-key');
      assert.equal(JSON.parse(String(init?.body)).model, 'claude-3-5-haiku-latest');
      return new Response(JSON.stringify({ content: [{ type: 'text', text: 'production answer' }] }), { status: 200 });
    },
  });
  assert.equal(await model.complete({ system: 's', prompt: 'p' }), 'production answer');
  assert.equal(url, 'https://api.anthropic.com/v1/messages');
});

test('provider failures give actionable local and production messages', async () => {
  const local = createAssistantModel('local', { fetch: async () => new Response('', { status: 404 }) });
  await assert.rejects(local.complete({ system: 's', prompt: 'p' }), /ollama pull llama3.1/i);
  const production = createAssistantModel('production', {
    productionConfig: { model: 'claude-haiku', apiKey: 'test-key' },
    fetch: async () => new Response('', { status: 503 }),
  });
  await assert.rejects(production.complete({ system: 's', prompt: 'p' }), /configured Haiku model and provider status/i);
});
