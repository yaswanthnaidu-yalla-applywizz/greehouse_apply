import type { NextFunction, Request, Response } from 'express';
import { constantTimeEqual, isLoopbackHostname } from './runBindings.js';

export function requireLocalBearer(expectedToken: string) {
  return (request: Request, response: Response, next: NextFunction): void => {
    const host = request.headers.host;
    if (!host) { response.status(403).json({ error: 'Host header required.' }); return; }
    let hostName: string;
    try { hostName = new URL(`http://${host}`).hostname; } catch { response.status(403).json({ error: 'Invalid Host header.' }); return; }
    if (!isLoopbackHostname(hostName)) { response.status(403).json({ error: 'Loopback host required.' }); return; }
    const origin = request.headers.origin;
    if (origin) {
      try {
        if (!isLoopbackHostname(new URL(origin).hostname)) { response.status(403).json({ error: 'Loopback origin required.' }); return; }
      } catch { response.status(403).json({ error: 'Invalid Origin header.' }); return; }
    }
    const authorization = request.headers.authorization || '';
    const match = /^Bearer (.+)$/.exec(authorization);
    if (!match || !constantTimeEqual(expectedToken, match[1])) { response.status(401).json({ error: 'Unauthorized.' }); return; }
    next();
  };
}

export function requireRunBearer(bindings: import('./runBindings.js').RunBindings) {
  return (request: Request, response: Response, next: NextFunction): void => {
    const host = request.headers.host;
    if (!host) { response.status(403).json({ error: 'Host header required.' }); return; }
    let hostName: string;
    try { hostName = new URL(`http://${host}`).hostname; } catch { response.status(403).json({ error: 'Invalid Host header.' }); return; }
    if (!isLoopbackHostname(hostName)) { response.status(403).json({ error: 'Loopback host required.' }); return; }
    const origin = request.headers.origin;
    if (origin) {
      try {
        if (!isLoopbackHostname(new URL(origin).hostname)) { response.status(403).json({ error: 'Loopback origin required.' }); return; }
      } catch { response.status(403).json({ error: 'Invalid Origin header.' }); return; }
    }
    const match = /^Bearer (.+)$/.exec(request.headers.authorization || '');
    const runId = match ? bindings.getRunIdForModelToken(match[1]) : null;
    if (!runId) { response.status(401).json({ error: 'Unauthorized.' }); return; }
    response.locals.authorizedRunId = runId;
    next();
  };
}
