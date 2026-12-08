import { startGreenhouseMcp } from '../src/mcp/server.js';

const coordinatorToken = process.env.APPLYWIZZ_AUTOBOTS_COORDINATOR_TOKEN;
if (!coordinatorToken || coordinatorToken.length < 32) {
  throw new Error('Set APPLYWIZZ_AUTOBOTS_COORDINATOR_TOKEN to the local coordinator service token.');
}

const host = process.env.GREENHOUSE_MCP_HOST || '127.0.0.1';
const port = Number(process.env.GREENHOUSE_MCP_PORT || process.env.PORT || '3210');
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('GREENHOUSE_MCP_PORT must be a valid TCP port.');
}

const allowNonLoopback = process.env.GREENHOUSE_MCP_ALLOW_NON_LOOPBACK === 'true';
const publicBaseUrl = process.env.GREENHOUSE_MCP_PUBLIC_URL?.trim() || undefined;

const service = await startGreenhouseMcp({ host, port, coordinatorToken, allowNonLoopback, publicBaseUrl });
process.stdout.write(`Greenhouse candidate MCP listening on ${service.url}\n`);

let closing = false;
const close = async () => {
  if (closing) return;
  closing = true;
  await service.close();
};
process.once('SIGINT', () => { void close().finally(() => { process.exitCode = 0; }); });
process.once('SIGTERM', () => { void close().finally(() => { process.exitCode = 0; }); });
