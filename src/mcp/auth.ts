import type { NextFunction, Request, Response } from 'express';
import { constantTimeEqual, isLoopbackHostname } from './runBindings.js';

function isAllowedHost(hostname: string, allowedHost?: string): boolean {
  const normalized = hostname.toLowerCase();
  if (isLoopbackHostname(normalized)) return true;
  return Boolean(allowedHost && normalized === allowedHost.toLowerCase());
}

function validateHostAndOrigin(request: Request, response: Response, allowedHost?: string): boolean {
  const host = request.headers.host;
  if (!host) { response.status(403).json({ error: 'Host header required.' }); return false; }
  let hostName: string;
  try { hostName = new URL(`http://${host}`).hostname; } catch { response.status(403).json({ error: 'Invalid Host header.' }); return false; }
  if (!isAllowedHost(hostName, allowedHost)) { response.status(403).json({ error: 'Allowed host required.' }); return false; }
  const origin = request.headers.origin;
  if (origin) {
    try {
      if (!isAllowedHost(new URL(origin).hostname, allowedHost)) { response.status(403).json({ error: 'Allowed origin required.' }); return false; }
    } catch { response.status(403).json({ error: 'Invalid Origin header.' }); return false; }
  }
  return true;
}

export function requireLocalBearer(expectedToken: string, allowedHost?: string) {
  return (request: Request, response: Response, next: NextFunction): void => {
    if (!validateHostAndOrigin(request, response, allowedHost)) return;
    const authorization = request.headers.authorization || '';
    const match = /^Bearer (.+)$/.exec(authorization);
    if (!match || !constantTimeEqual(expectedToken, match[1])) { response.status(401).json({ error: 'Unauthorized.' }); return; }
    next();
  };
}

export function requireRunBearer(bindings: import('./runBindings.js').RunBindings, allowedHost?: string) {
  return (request: Request, response: Response, next: NextFunction): void => {
    if (!validateHostAndOrigin(request, response, allowedHost)) return;
    const match = /^Bearer (.+)$/.exec(request.headers.authorization || '');
    const runId = match ? bindings.getRunIdForModelToken(match[1]) : null;
    if (!runId) { response.status(401).json({ error: 'Unauthorized.' }); return; }
    response.locals.authorizedRunId = runId;
    next();
  };
}
