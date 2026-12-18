export interface AssistantModel {
  complete(input: { system: string; prompt: string }): Promise<string>;
}

type AssistantMode = 'production' | 'local';
type ModelOptions = {
  fetch?: typeof fetch;
  productionConfig?: { model: string; apiKey: string; timeoutMs?: number };
};

const LOCAL_MODEL = 'llama3.1';
const LOCAL_OLLAMA_URL = 'http://127.0.0.1:11434';

export function createAssistantModel(mode: AssistantMode, options: ModelOptions = {}): AssistantModel {
  const request = options.fetch ?? fetch;
  if (mode === 'local') return { complete: (input) => completeWithOllama(input, request) };
  return { complete: (input) => completeWithClaude(input, request, options.productionConfig) };
}

async function completeWithOllama(input: { system: string; prompt: string }, request: typeof fetch): Promise<string> {
  let response: Response;
  try {
    response = await request(`${LOCAL_OLLAMA_URL}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: LOCAL_MODEL,
        stream: false,
        messages: [
          { role: 'system', content: input.system },
          { role: 'user', content: input.prompt },
        ],
      }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new Error(`Local assistant needs Ollama at ${LOCAL_OLLAMA_URL} with model ${LOCAL_MODEL}. Start Ollama and run ollama pull ${LOCAL_MODEL}.`);
  }

  if (!response.ok) {
    if (response.status === 404) {
      throw new Error(`Local assistant model ${LOCAL_MODEL} is unavailable. Run ollama pull ${LOCAL_MODEL}.`);
    }
    throw new Error(`Ollama returned HTTP ${response.status}. Check the local Ollama service.`);
  }

  const body = await response.json() as { message?: { content?: unknown } };
  if (typeof body.message?.content !== 'string') throw new Error('Ollama returned no assistant text.');
  return body.message.content;
}

async function completeWithClaude(input: { system: string; prompt: string }, request: typeof fetch,
  suppliedConfig?: ModelOptions['productionConfig']): Promise<string> {
  const config = suppliedConfig ?? await loadProductionConfig();
  const model = config.model.trim();
  if (!/haiku/i.test(model)) throw new Error('Production assistant requires CLAUDE_MODEL to be a configured Haiku model.');
  const apiKey = config.apiKey.trim();
  if (!apiKey) throw new Error('Production assistant requires ANTHROPIC_API_KEY or CLAUDE_API_KEY.');
  const response = await request('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model,
      max_tokens: 1024,
      system: input.system,
      messages: [{ role: 'user', content: input.prompt }],
    }),
    signal: AbortSignal.timeout(config.timeoutMs || 30_000),
  });

  if (!response.ok) throw new Error(`Claude API returned HTTP ${response.status}. Check the configured Haiku model and provider status.`);
  const body = await response.json() as { content?: Array<{ type?: string; text?: unknown }> };
  const text = body.content?.find((block) => block.type === 'text')?.text;
  if (typeof text !== 'string') throw new Error('Claude returned no assistant text.');
  return text;
}

async function loadProductionConfig(): Promise<NonNullable<ModelOptions['productionConfig']>> {
  const { config } = await import('../config/env.js');
  return {
    model: config.CLAUDE_MODEL,
    apiKey: config.ANTHROPIC_API_KEY || config.CLAUDE_API_KEY || '',
    timeoutMs: config.LLM_TIMEOUT_MS,
  };
}
