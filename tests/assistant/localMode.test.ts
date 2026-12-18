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
      page.setDefaultTimeout(8_000);
      const pageErrors: string[] = [];
      const failedResponses: string[] = [];
      page.on('pageerror', (error) => pageErrors.push(error.message));
      page.on('response', (response) => { if (response.status() >= 400) failedResponses.push(`${response.status()} ${response.url()}`); });
      await page.goto(`${baseUrl}/dev`);
      await page.waitForTimeout(1500);
      const renderedText = await page.locator('body').innerText();
      assert.match(renderedText, /Live operational health/i, `Dashboard did not render its system panel. URL: ${page.url()}; Body: ${renderedText}; Errors: ${pageErrors}; Failed requests: ${failedResponses}`);
      assert.match(renderedText, /Local fixture mode/);
      const wizardLauncher = page.getByRole('button', { name: 'Open Wizard assistant' });
      const vinsmokeLauncher = page.getByRole('button', { name: 'Open Mr. Vinsmoke assistant' });
      assert.equal(await wizardLauncher.count(), 1);
      assert.equal(await vinsmokeLauncher.count(), 1);
      const launcherBox = await wizardLauncher.boundingBox();
      assert.ok(launcherBox && launcherBox.x > (page.viewportSize()?.width ?? 1280) / 2, `Cat launchers should sit on the dashboard right side (box=${JSON.stringify(launcherBox)}).`);
      await page.emulateMedia({ reducedMotion: 'reduce' });
      assert.equal(await wizardLauncher.locator('img').evaluate((image) => getComputedStyle(image).animationName), 'none');

      await wizardLauncher.focus();
      await page.keyboard.press('Enter');
      assert.equal(await page.getByLabel('Wizard chat').count(), 1, 'Keyboard activation should open Wizard chat.');
      const message = page.getByRole('textbox', { name: 'Message' });
      const jobUrl = 'https://boards.greenhouse.io/fixture/jobs/1';
      await message.fill(`scan ${jobUrl} and apply later`);
      await page.getByRole('button', { name: 'Send message' }).click();
      await page.getByText(/I can only start scan, resolve, or apply workflows/i).waitFor();
      assert.equal(fixtureStore.records.has('last-wizard-request'), false, 'Ambiguous intent text must not start a workflow.');
      await message.fill(`scan ${jobUrl}`);
      await page.getByRole('button', { name: 'Send message' }).click();
      await page.getByRole('alert').waitFor();
      assert.match(await page.getByRole('alert').innerText(), /disabled in local fixture mode/i);
      assert.deepEqual(fixtureStore.records.get('last-wizard-request'), { action: 'scan', url: jobUrl, awlId: null });

      await page.getByRole('button', { name: 'Close assistant' }).click();
      await wizardLauncher.focus();
      await page.keyboard.press('Enter');
      const wizardMessage = page.getByRole('textbox', { name: 'Message' });
      await wizardMessage.fill(`resolve ${jobUrl}`);
      await page.getByRole('button', { name: 'Send message' }).click();
      await page.getByLabel('Candidate AWL ID').waitFor();
      await wizardMessage.fill('AWL-123');
      await page.getByRole('button', { name: 'Send message' }).click();
      await page.getByRole('alert').waitFor();
      assert.deepEqual(fixtureStore.records.get('last-wizard-request'), { action: 'resolve', url: jobUrl, awlId: null });
      const followUp = fixtureStore.records.get('last-wizard-input') as { runId: string; jobUrl: string | null; awlId: string | null };
      assert.match(followUp.runId, /^[0-9a-f-]{36}$/);
      assert.equal(followUp.jobUrl, null);
      assert.equal(followUp.awlId, 'AWL-123');
      await wizardMessage.fill('Why did this application fail?');
      await page.getByRole('button', { name: 'Send message' }).click();
      await page.getByText(/I still need a candidate AWL ID/i).waitFor();
      assert.equal((fixtureStore.records.get('last-wizard-input') as { awlId: string }).awlId, 'AWL-123', 'Unsupported follow-up text must not be logged as pending server work.');

      await page.getByRole('button', { name: 'Close assistant' }).click();
      await wizardLauncher.focus();
      await page.keyboard.press('Enter');
      const applyMessage = page.getByRole('textbox', { name: 'Message' });
      await applyMessage.fill(`for ${jobUrl} apply for this AWL-123`);
      await page.getByRole('button', { name: 'Send message' }).click();
      await page.getByRole('alert').waitFor();
      assert.deepEqual(fixtureStore.records.get('last-wizard-request'), { action: 'apply', url: jobUrl, awlId: 'AWL-123' });
      assert.equal(fixtureStore.records.has('submission-attempt'), false, 'An apply intent must not submit without the separate confirmation step.');

      await page.getByRole('button', { name: 'Close assistant' }).click();
      await wizardLauncher.focus();
      await page.keyboard.press('Enter');
      const templateUrl = 'https://fixtures.applywizz.invalid/template-job';
      const templateMessage = page.getByRole('textbox', { name: 'Message' });
      await templateMessage.fill(`please scan this ${templateUrl}`);
      await page.getByRole('button', { name: 'Send message' }).click();
      await page.getByText(/Synthetic local fixture template is ready/).waitFor();
      await templateMessage.fill('Can you show me the template?');
      await page.getByRole('button', { name: 'Send message' }).click();
      await page.getByText('fixture-question').waitFor();
      assert.ok(fixtureStore.records.has('template-read'), 'Template sharing should call the owner-scoped local fixture endpoint.');
      await templateMessage.fill('Why is this taking so long?');
      await page.getByRole('button', { name: 'Send message' }).click();
      await page.getByText(/I do not process free-form messages during a run/i).waitFor();

      await page.getByRole('button', { name: 'Close assistant' }).click();
      await wizardLauncher.focus();
      await page.keyboard.press('Enter');
      const fixtureApplyUrl = 'https://fixtures.applywizz.invalid/confirmation-job';
      const fixtureApplyMessage = page.getByRole('textbox', { name: 'Message' });
      await fixtureApplyMessage.fill(`for ${fixtureApplyUrl} apply for this AWL-123`);
      await page.getByRole('button', { name: 'Send message' }).click();
      await page.getByRole('region', { name: 'Submission confirmation' }).waitFor();
      await page.getByText(`Job URL: ${fixtureApplyUrl}`).waitFor();
      assert.equal(fixtureStore.records.has('confirmation-requested'), false, 'An apply intent must show the confirmation card without confirming automatically.');
      assert.equal(fixtureStore.records.has('submission-attempt'), false);
      await page.getByRole('button', { name: 'Confirm fixture preview' }).click();
      await page.getByRole('alert').waitFor();
      assert.match(await page.getByRole('alert').innerText(), /Live submission is disabled in local fixture mode/);
      assert.equal(fixtureStore.records.has('confirmation-requested'), true);
      assert.equal(fixtureStore.records.has('submission-attempt'), false);

      await page.getByRole('button', { name: 'Close assistant' }).click();
      await vinsmokeLauncher.focus();
      await page.keyboard.press('Enter');
      const ollamaRequests: Array<{ url: string; body: string }> = [];
      const ollama = mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        ollamaRequests.push({ url: String(input), body: String(init?.body || '') });
        return new Response(JSON.stringify({ message: { content: 'No application records exist in this isolated local fixture.' } }), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      });
      await page.getByRole('textbox', { name: 'Message' }).fill('What is the recent application activity?');
      await page.getByRole('button', { name: 'Send message' }).click();
      await page.getByText(/No application records exist in this isolated local fixture/).waitFor();
      assert.equal(ollamaRequests.length, 1);
      assert.equal(ollamaRequests[0].url, 'http://127.0.0.1:11434/api/chat');
      assert.equal(JSON.parse(ollamaRequests[0].body).model, 'llama3.1');
      assert.match(JSON.parse(ollamaRequests[0].body).messages[0].content, /fixture has no application records/i);
      ollama.mock.restore();

      const unavailableOllama = mock.method(globalThis, 'fetch', async () => { throw new TypeError('connection refused'); });
      await page.getByRole('textbox', { name: 'Message' }).fill('Can you check a failed application?');
      await page.getByRole('button', { name: 'Send message' }).click();
      await page.getByRole('alert').waitFor();
      assert.match(await page.getByRole('alert').innerText(), /Start Ollama and run ollama pull llama3\.1/i);
      unavailableOllama.mock.restore();
      assert.deepEqual(pageErrors, []);

      const adminPage = await browser.newPage();
      await adminPage.goto(`${baseUrl}/admin`);
      await adminPage.getByRole('button', { name: 'Open Wizard assistant' }).waitFor();
      await adminPage.getByRole('button', { name: 'Open Mr. Vinsmoke assistant' }).waitFor();
      await adminPage.close();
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
