import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { join, normalize, resolve, sep } from 'node:path';

const HOST = '127.0.0.1';
const OLLAMA = 'http://127.0.0.1:11434';
const MODEL = 'llama3.1';
const DIST = resolve(process.cwd(), 'dist/client');

const FORBIDDEN_ENV = [
  'DATABASE_URL', 'SUPABASE_URL', 'SUPABASE_ANON_KEY', 'SUPABASE_SERVICE_KEY', 'SUPABASE_SERVICE_ROLE_KEY',
  'ANTHROPIC_API_KEY', 'CLAUDE_API_KEY', 'OPENROUTER_API_KEY', 'GEMINI_API_KEY',
  'OPENAI_API_KEY', 'LLM_API_KEY', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY',
  'AWS_BEARER_TOKEN_BEDROCK', 'BEDROCK_API_KEY', 'ZOHO_CONNECTOR_URL', 'ZOHO_CONNECTOR_PASS',
  'APPLYWIZZ_API_URL', 'WORK_HISTORY_API_URL', 'CA_MAPPING_API_URL', 'AUTHORIZED_EMAILS_API',
  'AZURE_CLIENT_SECRET', 'SANDBOX', 'SANDBOX_TEST_MODE',
];

export interface LocalFixtureStore {
  readonly records: Map<string, unknown>;
}

export interface LocalAssistantRuntime {
  server: Server;
  fixtureStore: LocalFixtureStore;
  localToken: string;
}

export function createLocalFixtureStore(): LocalFixtureStore {
  return { records: new Map() };
}

export function assertNoProductionConfiguration(env: NodeJS.ProcessEnv): void {
  const configured = FORBIDDEN_ENV.filter((key) => Boolean(env[key]?.trim()));
  if (configured.length) {
    throw new Error(`Local assistant refuses production data credentials/configuration: ${configured.join(', ')}. Remove them from this process environment.`);
  }
}

export async function checkOllama(fetchImpl: typeof fetch = fetch): Promise<void> {
  let response: Response;
  try {
    response = await fetchImpl(`${OLLAMA}/api/tags`, { signal: AbortSignal.timeout(2_000) });
  } catch {
    throw new Error(`Ollama is not responding at ${OLLAMA}. Start Ollama and run: ollama pull ${MODEL}`);
  }
  if (!response.ok) throw new Error(`Ollama health check returned HTTP ${response.status}. Start Ollama and run: ollama pull ${MODEL}`);
  let body: { models?: Array<{ name?: string }> };
  try {
    body = await response.json() as { models?: Array<{ name?: string }> };
  } catch {
    throw new Error(`Ollama returned an invalid model list. Start Ollama and run: ollama pull ${MODEL}`);
  }
  if (!body.models?.some((entry) => entry.name?.split(':')[0] === MODEL)) {
    throw new Error(`Ollama model ${MODEL} is unavailable. Run: ollama pull ${MODEL}`);
  }
}

export async function startLocalAssistantServer(options: {
  port?: number;
  fixtureStore?: LocalFixtureStore;
  fetchImpl?: typeof fetch;
} = {}): Promise<LocalAssistantRuntime> {
  assertNoProductionConfiguration(process.env);
  await checkOllama(options.fetchImpl);
  if (!existsSync(join(DIST, 'dev', 'index.html'))) {
    throw new Error('Dashboard build is missing. Run npm run build:dashboard before starting the local assistant.');
  }

  const fixtureStore = options.fixtureStore ?? createLocalFixtureStore();
  const localToken = randomBytes(24).toString('hex');
  const server = createServer((req, res) => serveLocalRequest(req, res, fixtureStore, localToken));
  await new Promise<void>((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, HOST, () => {
      server.removeListener('error', reject);
      resolveListen();
    });
  });
  return { server, fixtureStore, localToken };
}

function serveLocalRequest(req: IncomingMessage, res: ServerResponse, store: LocalFixtureStore, token: string): void {
  const url = new URL(req.url ?? '/', `http://${HOST}`);
  if (req.method !== 'GET') return sendJson(res, 404, { error: 'Local fixture mode is read-only.' });

  if (url.pathname === '/__assistant_local_bootstrap.js') {
    if (url.searchParams.get('token') !== token) return sendJson(res, 404, { error: 'Not found.' });
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' });
    res.end(`localStorage.setItem('applywizz_auth_token',${JSON.stringify(token)});localStorage.setItem('applywizz_auth_user',JSON.stringify({email:'',role:'dev',name:'Local Fixture'}));localStorage.setItem('applywizz_role','dev');localStorage.setItem('applywizz_is_admin','true');localStorage.setItem('applywizz_session_expires_at',String(Date.now()+86400000));`);
    return;
  }

  if (url.pathname.startsWith('/api/')) {
    if (req.headers.authorization !== `Bearer ${token}`) return sendJson(res, 401, { error: 'Local fixture session required.' });
    if (url.pathname === '/api/auth/me') return sendJson(res, 200, { user: { email: '', role: 'dev', name: 'Local Fixture' } });
    if (url.pathname === '/api/candidates') return sendJson(res, 200, { candidates: [] });
    if (url.pathname === '/api/stats') return sendJson(res, 200, { totalCandidates: 0, totalApplications: 0, submitted: 0, failed: 0, statsAvailable: true, byAts: {} });
    if (url.pathname.startsWith('/api/dev/')) return sendJson(res, 200, localDevFixture(url.pathname, store));
    return sendJson(res, 404, { error: 'No local fixture exists for this endpoint.' });
  }

  const relative = url.pathname === '/dev' || url.pathname === '/dev/' ? 'dev/index.html' : url.pathname.slice(1);
  const file = resolve(DIST, normalize(relative));
  if (file !== DIST && !file.startsWith(`${DIST}${sep}`)) return sendJson(res, 404, { error: 'Not found.' });
  if (!existsSync(file) || !statSync(file).isFile()) return sendJson(res, 404, { error: 'Not found.' });
  let body = readFileSync(file);
  if (file.endsWith(`${sep}dev${sep}index.html`)) {
    const html = body.toString('utf8').replace('<head>', `<head><script src="/__assistant_local_bootstrap.js?token=${token}"></script>`);
    body = Buffer.from(html);
  }
  res.writeHead(200, { 'content-type': file.endsWith('.html') ? 'text/html; charset=utf-8' : contentType(file), 'cache-control': 'no-store' });
  res.end(body);
}

function localDevFixture(pathname: string, store: LocalFixtureStore): unknown {
  if (pathname === '/api/dev/health') return {
    status: 'local-fixture',
    database: 'none',
    storeSize: store.records.size,
    byAts: {
      greenhouse: { total: 0, submitted: 0, applied: 0, failed: 0 },
      ashby: { total: 0, submitted: 0, applied: 0, failed: 0 },
    },
    totalApplications: 0,
    submitted: 0,
    applied: 0,
    failed: 0,
    queued: 0,
    statsAvailable: true,
    dateRange: { label: 'Local fixture' },
    probes: [],
    queue: { queued: 0, applying: 0, stuck: 0, applied: 0 },
    workers: { running: false, inFlightCount: 0, idleCount: 0 },
    ingest: { running: false, message: 'Local fixture mode' },
  };
  if (pathname === '/api/dev/stats/trend') return { trend: [] };
  if (pathname === '/api/dev/email-proofs/status') return { pendingProofCount: 0 };
  if (pathname.includes('/queue')) return {
    queue: { queued: 0, applying: 0, stuck: 0 },
    workers: { running: false, idleCount: 0, laneLengths: {} },
    running: [],
    pending: [],
  };
  if (pathname.includes('/runs')) return { runs: [] };
  if (pathname.includes('/errors')) return { errors: [] };
  if (pathname.includes('/diagnostics')) return { diagnostics: [], count: 0 };
  if (pathname.includes('/integrations')) return { integrations: [] };
  return {};
}

function contentType(file: string): string {
  if (file.endsWith('.js')) return 'text/javascript; charset=utf-8';
  if (file.endsWith('.css')) return 'text/css; charset=utf-8';
  if (file.endsWith('.svg')) return 'image/svg+xml';
  if (file.endsWith('.png')) return 'image/png';
  if (file.endsWith('.webp')) return 'image/webp';
  return 'application/octet-stream';
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function openDashboard(url: string): Promise<void> {
  const command = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  await new Promise<void>((resolveOpen, reject) => {
    execFile(command[0], command[1], (error) => error ? reject(error) : resolveOpen());
  });
}

export async function openDashboardOrClose(server: Server, url: string, open = openDashboard): Promise<void> {
  try {
    await open(url);
  } catch (error) {
    await new Promise<void>((resolveClose) => {
      if (!server.listening) return resolveClose();
      server.close(() => resolveClose());
    });
    throw error;
  }
}

if (process.argv[1]?.endsWith('assistant-local.ts')) {
  try {
    const runtime = await startLocalAssistantServer({ port: Number(process.env.ASSISTANT_LOCAL_PORT || 4179) });
    const address = runtime.server.address();
    if (!address || typeof address === 'string') throw new Error('Could not determine the local assistant address.');
    const url = `http://${HOST}:${address.port}/dev`;
    console.log(`Local assistant fixture server: ${url}`);
    console.log('Data store: in-memory and disposable; live submission endpoints are disabled.');
    const close = () => runtime.server.close();
    process.once('SIGINT', close);
    process.once('SIGTERM', close);
    await openDashboardOrClose(runtime.server, url);
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Could not start local assistant.');
    process.exitCode = 1;
  }
}
