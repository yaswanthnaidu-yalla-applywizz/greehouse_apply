import { Router, type RequestHandler, type Response } from 'express';
import { requireAuth, type AuthenticatedRequest } from '../middleware/auth.js';
import { resolveRoleFromRequest } from './requireRole.js';
import { createAssistantStore } from '../../assistant/store.js';
import { createWizardService } from '../../assistant/wizard.js';
import { answerVinsmoke } from '../../assistant/vinsmoke.js';
import { createWizardSubmissionService } from '../../assistant/submission.js';
import { isApplicationUuid } from '../../db/storage.js';
import type { AssistantStore } from '../../assistant/types.js';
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

function withoutTemplate<T extends { templateSnapshot: unknown | null }>(run: T): T {
  return { ...run, templateSnapshot: null };
}

function deny(res: Response): void {
  res.status(403).json({ error: 'Assistant access requires an authenticated admin or dev user.' });
}

export function createAssistantRouter(options: {
  storeFactory?: typeof createAssistantStore;
  wizardFactory?: (principal: AssistantPrincipal, store: AssistantStore) => ReturnType<typeof createWizardService>;
  authenticate?: RequestHandler;
} = {}) {
  const router = Router();
  const storeFactory = options.storeFactory ?? createAssistantStore;
  const wizardFactory = options.wizardFactory ?? ((principal, store) => createWizardService({
    ownerId: principal.id, ownerRole: principal.role, store,
  }));
  const wizardFor = (principal: AssistantPrincipal) => wizardFactory(principal, storeFactory());
  router.use(options.authenticate ?? requireAuth, (req: AuthenticatedRequest, res, next) => {
    if (!assistantPrincipal(req)) { deny(res); return; }
    next();
  });

router.post('/vinsmoke', async (req: AuthenticatedRequest, res) => {
  const principal = assistantPrincipal(req)!;
  const text = req.body?.text;
  if (typeof text !== 'string' || !text.trim() || text.length > 8000) {
    res.status(400).json({ error: 'text must contain 1 to 8000 characters.' }); return;
  }
  try {
    const answer = await answerVinsmoke({ actorId: principal.id, role: principal.role, text: text.trim() });
    res.status(200).json({ answer });
  } catch (error) {
    res.status(503).json({ error: error instanceof Error ? error.message : 'Vinsmoke could not answer from application records.' });
  }
});

router.post('/', async (req: AuthenticatedRequest, res) => {
  const principal = assistantPrincipal(req)!;
  const body = req.body || {};
  if (!actions.has(body.action)) { res.status(400).json({ error: 'action must be scan, resolve, or apply.' }); return; }
  if (body.url != null && (typeof body.url !== 'string' || body.url.length > 4096)) {
    res.status(400).json({ error: 'url must be a string of at most 4096 characters.' }); return;
  }
  if (body.awlId != null && (typeof body.awlId !== 'string' || body.awlId.length > 100)) {
    res.status(400).json({ error: 'awlId must be a string of at most 100 characters.' }); return;
  }
  try {
    const run = await wizardFor(principal).startWizardRun({
      action: body.action, jobUrl: body.url?.trim() || undefined, awlId: body.awlId?.trim() || undefined,
    });
    res.status(201).json({ run });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Could not create assistant run.';
    res.status(/scans remain disabled/i.test(message) ? 503 : (/job url|supported greenhouse|malformed|private|reserved|redirect/i.test(message) ? 400 : 500)).json({ error: message });
  }
});

router.get('/:runId/template', async (req: AuthenticatedRequest, res) => {
  const principal = assistantPrincipal(req)!;
  const runId = req.params.runId;
  if (typeof runId !== 'string' || !UUID_RE.test(runId)) { res.status(404).json({ error: 'Run not found.' }); return; }
  try {
    const template = await wizardFor(principal).getRunTemplate(runId);
    res.json({ template });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Could not read scanned template.';
    res.status(/not found/i.test(message) ? 404 : (/not ready/i.test(message) ? 409 : 500)).json({ error: message });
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
    res.json({ run: withoutTemplate(run) });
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

router.get('/:runId/proof', async (req: AuthenticatedRequest, res) => {
  const principal = assistantPrincipal(req)!;
  const runId = req.params.runId;
  if (typeof runId !== 'string' || !UUID_RE.test(runId)) { res.status(404).json({ error: 'Run not found.' }); return; }
  try {
    const store = storeFactory();
    const run = await store.get(runId, principal.id);
    if (!run || (run.ownerRole === 'dev' && principal.role !== 'dev')) { res.status(404).json({ error: 'Run not found.' }); return; }
    if (run.state !== 'confirmed') { res.status(409).json({ error: 'Submission is not confirmed.' }); return; }
    const events = await store.listEvents(run.id, principal.id);
    const event = events?.slice().reverse().find((entry) => entry.type === 'submission_confirmed');
    const proof = event?.payload as { screenshotAvailable?: boolean } | undefined;
    if (!proof?.screenshotAvailable || !run.applicationId || !isApplicationUuid(run.applicationId) || !run.url) {
      res.status(404).json({ error: 'Submission was confirmed, but its screenshot is unavailable.' }); return;
    }
    const proofUrl = `/api/applications/${encodeURIComponent(run.applicationId)}/proof-url?kind=web&jobUrl=${encodeURIComponent(run.url)}`;
    res.json({ proofUrl });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Could not read submission proof.' });
  }
});

router.post('/:runId/input', async (req: AuthenticatedRequest, res) => {
  const principal = assistantPrincipal(req)!;
  const runId = req.params.runId;
  if (typeof runId !== 'string' || !UUID_RE.test(runId)) { res.status(404).json({ error: 'Run not found.' }); return; }
  const body = req.body || {};
  if (body.fingerprint != null || body.answer != null) {
    if (typeof body.fingerprint !== 'string' || typeof body.answer !== 'string' || body.fingerprint.length > 64 || body.answer.length > 8000) {
      res.status(400).json({ error: 'fingerprint and answer must be strings within the supported lengths.' }); return;
    }
    try {
      const run = await wizardFor(principal).answerWizardQuestion(runId, body.fingerprint, body.answer);
      res.status(200).json({ run, message: 'Answer saved to the candidate QA bank.' });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not save wizard answer.';
      const status = /not found/i.test(message) ? 404
        : (/not saved|Supabase|unavailable|exceeded its answer lease|could not renew/i.test(message) ? 503
          : (/reservation|reclaimed|being processed|lease has not expired|changed while/i.test(message) ? 409 : 400));
      res.status(status).json({ error: message });
    }
    return;
  }
  if (body.jobUrl != null || body.awlId != null) {
    if ((body.jobUrl != null && (typeof body.jobUrl !== 'string' || body.jobUrl.length > 4096)) ||
        (body.awlId != null && (typeof body.awlId !== 'string' || body.awlId.length > 100))) {
      res.status(400).json({ error: 'jobUrl or awlId has an invalid type or length.' }); return;
    }
    try {
      const run = await wizardFor(principal).provideWizardInput(runId, {
        jobUrl: typeof body.jobUrl === 'string' ? body.jobUrl : undefined,
        awlId: typeof body.awlId === 'string' ? body.awlId : undefined,
      });
      res.status(200).json({ run });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not continue wizard run.';
      res.status(/not found/i.test(message) ? 404 : (/scans remain disabled/i.test(message) ? 503 : 400)).json({ error: message });
    }
    return;
  }
  const text = body.text;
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
    const expectedVersion = req.body?.expectedVersion;
    if (!Number.isSafeInteger(expectedVersion)) { res.status(400).json({ error: 'expectedVersion must be an integer.' }); return; }
    const confirmation = req.body?.confirmation;
    if (!confirmation || typeof confirmation !== 'object' ||
        ['candidateName', 'awlId', 'companyName', 'jobTitle', 'jobUrl'].some((key) => typeof confirmation[key] !== 'string')) {
      res.status(400).json({ error: 'confirmation must include the displayed candidate and job details.' }); return;
    }
    const store = storeFactory();
    const run = await createWizardSubmissionService({ ownerId: principal.id, ownerRole: principal.role, store })
      .confirmWizardSubmission(runId, expectedVersion, confirmation);
    res.status(200).json({ run: withoutTemplate(run) });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Could not record confirmation.';
    res.status(/changed|not awaiting confirmation|candidate and job/i.test(message) ? 409 : (/disabled until durable/i.test(message) ? 503 : 500)).json({ error: message });
  }
});

router.post('/:runId/recover', async (req: AuthenticatedRequest, res) => {
  const principal = assistantPrincipal(req)!;
  const runId = req.params.runId;
  if (typeof runId !== 'string' || !UUID_RE.test(runId)) { res.status(404).json({ error: 'Run not found.' }); return; }
  try {
    const run = await createWizardSubmissionService({ ownerId: principal.id, ownerRole: principal.role, store: storeFactory() })
      .recoverWizardSubmission(runId);
    res.json({ run: withoutTemplate(run) });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Could not recover submission.';
    res.status(/not found/i.test(message) ? 404 : (/another recovery|no interrupted/i.test(message) ? 409 : 503)).json({ error: message });
  }
});

  return router;
}

export const assistantRouter = createAssistantRouter();
