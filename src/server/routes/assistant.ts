import { Router, type RequestHandler, type Response } from 'express';
import { requireAuth, type AuthenticatedRequest } from '../middleware/auth.js';
import { resolveRoleFromRequest } from './requireRole.js';
import { createAssistantStore } from '../../assistant/store.js';
import type { AssistantAction, AssistantRole } from '../../assistant/types.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const actions = new Set<AssistantAction>(['scan', 'resolve', 'apply']);

export interface AssistantPrincipal {
  id: string;
  role: AssistantRole;
}

export function assistantPrincipal(req: AuthenticatedRequest): AssistantPrincipal | null {
  const user = req.user as Record<string, unknown> | undefined;
  const id = typeof user?.id === 'string' ? user.id : '';
  const role = resolveRoleFromRequest(req);
  if (!UUID_RE.test(id) || (role !== 'admin' && role !== 'dev')) return null;
  return { id, role };
}

export function isAssistantRunVisible(ownerId: string, principal: AssistantPrincipal): boolean {
  return ownerId === principal.id;
}

function deny(res: Response): void {
  res.status(403).json({ error: 'Assistant access requires an authenticated admin or dev user.' });
}

export function createAssistantRouter(options: {
  storeFactory?: typeof createAssistantStore;
  authenticate?: RequestHandler;
} = {}) {
  const router = Router();
  const storeFactory = options.storeFactory ?? createAssistantStore;
  router.use(options.authenticate ?? requireAuth, (req: AuthenticatedRequest, res, next) => {
    if (!assistantPrincipal(req)) { deny(res); return; }
    next();
  });

router.post('/', async (req: AuthenticatedRequest, res) => {
  const principal = assistantPrincipal(req)!;
  const body = req.body || {};
  if (!actions.has(body.action)) { res.status(400).json({ error: 'action must be scan, resolve, or apply.' }); return; }
  if (body.ats != null && body.ats !== 'greenhouse' && body.ats !== 'ashby') {
    res.status(400).json({ error: 'ats must be greenhouse or ashby.' }); return;
  }
  if (body.url != null && (typeof body.url !== 'string' || body.url.length > 4096)) {
    res.status(400).json({ error: 'url must be a string of at most 4096 characters.' }); return;
  }
  if (body.awlId != null && (typeof body.awlId !== 'string' || body.awlId.length > 100)) {
    res.status(400).json({ error: 'awlId must be a string of at most 100 characters.' }); return;
  }
  try {
    const run = await storeFactory().create({
      ownerId: principal.id, ownerRole: principal.role, action: body.action,
      ats: body.ats ?? null, url: body.url?.trim() || null, awlId: body.awlId?.trim() || null,
    });
    res.status(201).json({ run });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Could not create assistant run.' });
  }
});

router.get('/:runId', async (req: AuthenticatedRequest, res) => {
  const principal = assistantPrincipal(req)!;
  const runId = req.params.runId;
  if (typeof runId !== 'string' || !UUID_RE.test(runId)) { res.status(404).json({ error: 'Run not found.' }); return; }
  try {
    const run = await storeFactory().get(runId, principal.id);
    if (!run || !isAssistantRunVisible(run.ownerId, principal)) { res.status(404).json({ error: 'Run not found.' }); return; }
    if (run.ownerRole === 'dev' && principal.role !== 'dev') { res.status(404).json({ error: 'Run not found.' }); return; }
    res.json({ run });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Could not read assistant run.' });
  }
});

router.get('/:runId/events', async (req: AuthenticatedRequest, res) => {
  const principal = assistantPrincipal(req)!;
  const runId = req.params.runId;
  if (typeof runId !== 'string' || !UUID_RE.test(runId)) { res.status(404).json({ error: 'Run not found.' }); return; }
  const after = req.query.after == null ? 0 : Number(req.query.after);
  if (!Number.isSafeInteger(after) || after < 0) { res.status(400).json({ error: 'after must be a non-negative event id.' }); return; }
  try {
    const events = await storeFactory().listEvents(runId, principal.id, after);
    if (!events) { res.status(404).json({ error: 'Run not found.' }); return; }
    const run = await storeFactory().get(runId, principal.id);
    if (run?.ownerRole === 'dev' && principal.role !== 'dev') { res.status(404).json({ error: 'Run not found.' }); return; }
    res.json({ events });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Could not read assistant events.' });
  }
});

router.post('/:runId/input', async (req: AuthenticatedRequest, res) => {
  const principal = assistantPrincipal(req)!;
  const runId = req.params.runId;
  if (typeof runId !== 'string' || !UUID_RE.test(runId)) { res.status(404).json({ error: 'Run not found.' }); return; }
  const text = req.body?.text;
  if (typeof text !== 'string' || text.trim().length === 0 || text.length > 8000) {
    res.status(400).json({ error: 'text must contain 1 to 8000 characters.' }); return;
  }
  try {
    const store = storeFactory();
    const run = await store.get(runId, principal.id);
    if (!run || (run.ownerRole === 'dev' && principal.role !== 'dev')) { res.status(404).json({ error: 'Run not found.' }); return; }
    const event = await store.appendEvent(run.id, principal.id, principal.id, 'user_input', { text: text.trim() });
    if (!event) { res.status(404).json({ error: 'Run not found.' }); return; }
    res.status(201).json({ event });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Could not save assistant input.' });
  }
});

router.post('/:runId/confirm', async (req: AuthenticatedRequest, res) => {
  const principal = assistantPrincipal(req)!;
  const runId = req.params.runId;
  if (typeof runId !== 'string' || !UUID_RE.test(runId)) { res.status(404).json({ error: 'Run not found.' }); return; }
  try {
    const store = storeFactory();
    const run = await store.get(runId, principal.id);
    if (!run || (run.ownerRole === 'dev' && principal.role !== 'dev')) { res.status(404).json({ error: 'Run not found.' }); return; }
    if (run.action !== 'apply' || run.state !== 'awaiting_confirmation') {
      res.status(409).json({ error: 'This run is not awaiting submission confirmation.' }); return;
    }
    const expectedVersion = req.body?.expectedVersion;
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion !== run.version) {
      res.status(409).json({ error: 'Run changed; refresh before confirming.' }); return;
    }
    const updatedRun = await store.transition(run.id, principal.id, expectedVersion, 'awaiting_confirmation', 'confirmation_recorded', {
      actorId: principal.id, type: 'submission_confirmation_requested', payload: { action: run.action },
    });
    if (!updatedRun) { res.status(409).json({ error: 'Run changed; refresh before confirming.' }); return; }
    res.status(202).json({ run: updatedRun, message: 'Confirmation recorded; submission workflow is not enabled for this run yet.' });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Could not record confirmation.' });
  }
});

  return router;
}

export const assistantRouter = createAssistantRouter();
