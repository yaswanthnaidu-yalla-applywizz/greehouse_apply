import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { afterEach, describe, it, mock } from 'node:test';
import { chromium } from 'playwright';
import { createAssistantModel } from '../../src/assistant/model.js';
import {
  assertNoProductionConfiguration,
  checkOllama,
  createLocalFixtureStore,
  openDashboardOrClose,
  startLocalAssistantServer,
} from '../../scripts/assistant-local.js';

afterEach(() => mock.restoreAll());

describe('assistant model boundary', () => {
  it('sends local requests only to loopback Ollama using llama3.1', async () => {
    const fetchMock = mock.method(globalThis, 'fetch', async () => new Response(
      JSON.stringify({ message: { content: 'local reply' } }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ));

    const result = await createAssistantModel('local').complete({ system: 'system', prompt: 'prompt' });

    assert.equal(result, 'local reply');
    assert.equal(fetchMock.mock.callCount(), 1);
    const [url, init] = fetchMock.mock.calls[0].arguments;
    assert.equal(url, 'http://127.0.0.1:11434/api/chat');
    assert.equal(JSON.parse(String(init?.body)).model, 'llama3.1');
  });

  it('explains how to install llama3.1 when Ollama does not have the model', async () => {
    mock.method(globalThis, 'fetch', async () => new Response('model not found', { status: 404 }));

    await assert.rejects(
      createAssistantModel('local').complete({ system: 'system', prompt: 'prompt' }),
      /ollama pull llama3\.1/,
    );
  });

  it('never sends local requests to Anthropic when Ollama is unavailable', async () => {
    const fetchMock = mock.method(globalThis, 'fetch', async () => {
      throw new TypeError('connection refused');
    });

    await assert.rejects(
      createAssistantModel('local').complete({ system: 'system', prompt: 'prompt' }),
      /Start Ollama and run ollama pull llama3\.1/,
    );
    assert.equal(fetchMock.mock.calls.length, 1);
    assert.equal(fetchMock.mock.calls[0].arguments[0], 'http://127.0.0.1:11434/api/chat');
  });

  it('fails startup with an actionable error when Ollama is unavailable or lacks llama3.1', async () => {
    await assert.rejects(checkOllama(async () => { throw new TypeError('connection refused'); }), /Start Ollama and run: ollama pull llama3\.1/);
    await assert.rejects(checkOllama(async () => new Response(JSON.stringify({ models: [] }), { status: 200 })), /ollama pull llama3\.1/);
  });

  it('refuses production credentials and data sources', () => {
    assert.throws(
      () => assertNoProductionConfiguration({ SUPABASE_URL: 'https://example.invalid', DATABASE_URL: 'postgres://example' }),
      /refuses production data credentials\/configuration/,
    );
  });

  it('binds only to loopback, uses a disposable fixture store, and cannot dispatch applications', async (t) => {
    const fixtureStore = createLocalFixtureStore();
    const credentialNames = [
      'DATABASE_URL', 'SUPABASE_URL', 'SUPABASE_ANON_KEY', 'SUPABASE_SERVICE_KEY', 'SUPABASE_SERVICE_ROLE_KEY',
      'ANTHROPIC_API_KEY', 'CLAUDE_API_KEY', 'OPENROUTER_API_KEY', 'GEMINI_API_KEY',
      'OPENAI_API_KEY', 'LLM_API_KEY', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY',
      'AWS_BEARER_TOKEN_BEDROCK', 'BEDROCK_API_KEY', 'ZOHO_CONNECTOR_URL', 'ZOHO_CONNECTOR_PASS',
      'APPLYWIZZ_API_URL', 'WORK_HISTORY_API_URL', 'CA_MAPPING_API_URL', 'AUTHORIZED_EMAILS_API',
      'AZURE_CLIENT_SECRET', 'SANDBOX', 'SANDBOX_TEST_MODE',
    ];
    const credentials = new Map(credentialNames.filter((key) => process.env[key]).map((key) => [key, process.env[key]!]));
    for (const key of credentialNames) delete process.env[key];
    let runtime;
    try {
      runtime = await startLocalAssistantServer({
        fixtureStore,
        fetchImpl: async () => new Response(JSON.stringify({ models: [{ name: 'llama3.1:latest' }] }), { status: 200 }),
      });
    } finally {
      for (const [key, value] of credentials) process.env[key] = value;
    }
    t.after(() => new Promise<void>((resolve, reject) => runtime.server.close((error) => error ? reject(error) : resolve())));

    const address = runtime.server.address();
    assert.ok(address && typeof address !== 'string');
    assert.equal(address.address, '127.0.0.1');
    assert.equal(runtime.fixtureStore, fixtureStore);
    assert.equal(runtime.fixtureStore.records.size, 0);

    const baseUrl = `http://127.0.0.1:${address.port}`;
    const health = await fetch(`${baseUrl}/api/dev/health`, { headers: { authorization: `Bearer ${runtime.localToken}` } });
    const healthPayload = await health.json();
    assert.deepEqual(healthPayload.queue, { queued: 0, applying: 0, stuck: 0, applied: 0 });
    assert.deepEqual(healthPayload.workers, { running: false, inFlightCount: 0, idleCount: 0 });
    assert.equal(healthPayload.database, 'none');

    const devPage = await fetch(`${baseUrl}/dev`);
    assert.equal(devPage.status, 200, await devPage.text());

    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      const pageErrors: string[] = [];
      const failedResponses: string[] = [];
      page.on('pageerror', (error) => pageErrors.push(error.message));
      page.on('response', (response) => { if (response.status() >= 400) failedResponses.push(`${response.status()} ${response.url()}`); });
      await page.goto(`${baseUrl}/dev`);
      await page.waitForTimeout(1500);
      const renderedText = await page.locator('body').innerText();
      assert.match(renderedText, /Live operational health/, `Dashboard did not render its system panel. URL: ${page.url()}; Body: ${renderedText}; Errors: ${pageErrors}; Failed requests: ${failedResponses}`);
      assert.match(renderedText, /Local fixture mode/);
      assert.deepEqual(pageErrors, []);
    } finally {
      await browser.close();
    }

    const submit = await fetch(`${baseUrl}/api/submissions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${runtime.localToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ applicationId: 'fixture' }),
    });
    assert.equal(submit.status, 404);
    assert.match((await submit.json()).error, /read-only/);
  });

  it('closes the fixture listener when opening the dashboard fails', async () => {
    const server = createServer();
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });

    await assert.rejects(
      openDashboardOrClose(server, 'http://127.0.0.1/dev', async () => { throw new Error('browser unavailable'); }),
      /browser unavailable/,
    );
    assert.equal(server.listening, false);
  });

  it('uses the configured Claude Haiku model only in production mode', async () => {
    const previousModel = process.env.CLAUDE_MODEL;
    const previousKey = process.env.ANTHROPIC_API_KEY;
    process.env.CLAUDE_MODEL = 'claude-haiku-fixture';
    process.env.ANTHROPIC_API_KEY = 'test-only-key';
    const fetchMock = mock.method(globalThis, 'fetch', async () => new Response(
      JSON.stringify({ content: [{ type: 'text', text: 'production reply' }] }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ));
    try {
      const result = await createAssistantModel('production').complete({ system: 'system', prompt: 'prompt' });
      assert.equal(result, 'production reply');
      assert.equal(fetchMock.mock.callCount(), 1);
      assert.equal(fetchMock.mock.calls[0].arguments[0], 'https://api.anthropic.com/v1/messages');
      assert.equal(JSON.parse(String(fetchMock.mock.calls[0].arguments[1]?.body)).model, 'claude-haiku-fixture');
    } finally {
      if (previousModel === undefined) delete process.env.CLAUDE_MODEL;
      else process.env.CLAUDE_MODEL = previousModel;
      if (previousKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = previousKey;
    }
  });
});
