/**
 * @fileoverview Express Router for Application Submissions, Dry-Runs, and Proofs (Phase V2-4).
 *
 * Endpoints:
 * - POST /api/applications/:id/dry-run: Triggers headful dry-run form filling and captures screenshot
 * - POST /api/applications/:id/submit: Triggers live automated submission
 * - POST /api/applications/:id/submit-otp: Fills OTP on paused session and completes submission
 * - GET  /api/applications/:id/proof: Retrieves web proof screenshot URL and timestamp
 */

import { Router, Request, Response } from 'express';
import axios from 'axios';
import { config } from '../../config/env.js';
import { runDryRun } from '../../submitter/dryRun.js';
import {
  runLiveSubmit,
  resolvePausedSession,
  submitOtpToPausedSession,
} from '../../submitter/liveSubmit.js';
import { submitAshbyApplication } from '../../submitter/ashbySubmit.js';
import { submitLeverApplication } from '../../submitter/leverSubmit.js';
import { dispatchSynchronousSubmission, synchronousFailureDisposition } from './synchronousSubmission.js';
import { claimSynchronousSubmission } from '../../db/applicationRecovery.js';
import { captureAndSaveEmailProof } from '../../submitter/proofCapture.js';
import { emailProofPoller } from '../../submitter/emailProofPoller.js';
import {
  getApplication,
  getApplicationByCandidateAndJob,
  updateStatus,
  enqueueApplication,
  hydrateApplicationProofUrls,
} from '../../db/applications.js';
import { otpResolutionService } from '../../services/otpResolutionService.js';
import { isUserAdmin } from './auth.js';
import { verifyUserJwt } from '../services/nativeAuthService.js';
import {
  assertApplywizzZohoConnected,
  resolveApplywizzIdFromApplicationRef,
} from '../../db/zohoConnected.js';
import {
  getSignedProofUrl,
  downloadProofBuffer,
  PROOFS_BUCKET,
  PROOFS_FAILED_BUCKET,
  PROOFS_MAIL_BUCKET,
  webProofStoragePath,
  failedProofStoragePath,
  emailProofStoragePath,
  isApplicationUuid,
} from '../../db/storage.js';
import { createLogger } from '../../utils/logger.js';
import { isSandboxTestMode } from '../../config/sandboxTestMode.js';
import { insertAuditEvent, SUBMIT_CLICK_AUDIT_ACTION } from '../../db/events.js';
import { getDbClient, isSupabaseConfigured } from '../../db/client.js';
import { resolveRole } from './auth.js';
import { persistApprovedAiAnswersToQaBank } from '../../db/qaBankPersistence.js';
import { promoteSubmittedAiAnswers } from '../../db/aiAnswerReviews.js';

const log = createLogger('Submissions');

export const submissionsRouter = Router();

submissionsRouter.use((req, res, next) => {
  if (isSandboxTestMode() && req.method !== 'GET' && req.method !== 'HEAD') {
    res.status(403).json({ success: false, error: 'Submission actions are disabled in sandbox test mode.' });
    return;
  }
  next();
});

async function ensureZohoConnectedForApplication(
  req: Request,
  res: Response,
  appId: string
): Promise<boolean> {
  const user = (req as any).user;
  const userEmail = (user?.email || '').trim().toLowerCase();
  const isAdmin = isUserAdmin(user || userEmail);
  const jobUrl = req.body?.jobUrl;

  const applywizzId = await resolveApplywizzIdFromApplicationRef(appId, jobUrl);
  if (!applywizzId) {
    res.status(404).json({
      success: false,
      error: `Could not resolve candidate for application '${appId}'.`,
    });
    return false;
  }

  const gate = await assertApplywizzZohoConnected(applywizzId, { isAdmin, allowAdminDemo: true });
  if (!gate.allowed) {
    res.status(403).json({ success: false, error: gate.error });
    return false;
  }

  return true;
}

function getWorkerServiceUrl(): string {
  if (process.env.ENABLE_QUEUE_WORKER === 'true') {
    return ''; // Worker service itself executes in-process
  }
  return (process.env.WORKER_SERVICE_URL || config.WORKER_SERVICE_URL || '').trim().replace(/\/+$/, '');
}

async function proxyToWorker(
  req: Request,
  res: Response,
  targetPath: string
): Promise<boolean> {
  const workerUrl = getWorkerServiceUrl();
  if (!workerUrl) {
    return false; // Fall back to local execution
  }

  const fullUrl = `${workerUrl}${targetPath}`;
  log.info(`[Submissions Router] 🔀 Proxying ${req.method} ${targetPath} to worker at ${fullUrl}`);

  try {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
    };
    if (req.headers.authorization) {
      headers.authorization = req.headers.authorization;
    }
    if (req.headers.cookie) {
      headers.cookie = req.headers.cookie;
    }
    if (req.headers['x-view-as']) {
      headers['x-view-as'] = String(req.headers['x-view-as']);
    }
    if (req.headers['x-view-as-manager-email']) {
      headers['x-view-as-manager-email'] = String(req.headers['x-view-as-manager-email']);
    }
    const userEmail = (req as any).user?.email || req.body?.assignedCaEmail;
    if (userEmail) {
      headers['x-user-email'] = String(userEmail);
    }
    if ((req as any).user?.role) {
      headers['x-user-role'] = String((req as any).user.role);
    }
    if (process.env.INTERNAL_API_SECRET) {
      headers['x-internal-secret'] = process.env.INTERNAL_API_SECRET;
    }

    const response = await axios({
      method: req.method as any,
      url: fullUrl,
      headers,
      params: req.query,
      data: req.body,
      validateStatus: () => true, // Pipe all status codes through
      timeout: 120000,
    });

    if (response.status >= 400) {
      log.error('[Submissions] Proxy to worker failed', {
        url: fullUrl,
        status: response.status,
        body: response.data,
      });
    }

    res.status(response.status).json(response.data);
    return true;
  } catch (err: any) {
    log.error('[Submissions] Proxy to worker failed', {
      url: fullUrl,
      status: err.response?.status || 502,
      body: err.response?.data || err.message,
    });
    res.status(err.response?.status || 502).json(
      err.response?.data || {
        success: false,
        error: `Failed to proxy request to worker service: ${err.message}`,
      }
    );
    return true;
  }
}

/**
 * POST /api/applications/:id/dry-run
 * Executes a headful dry-run for the specified application.
 */
submissionsRouter.post('/:id/dry-run', async (req: Request, res: Response): Promise<void> => {
  const rawId = req.params.id;
  const appId = Array.isArray(rawId) ? rawId[0] : String(rawId || '');
  const userEmail = (req as any).user?.email || req.body?.assignedCaEmail || 'anonymous';
  log.info(`[Submissions Router] 🎬 POST /api/applications/${appId}/dry-run requested by ${userEmail}`);

  if (await proxyToWorker(req, res, `/api/applications/${encodeURIComponent(appId)}/dry-run`)) {
    return;
  }

  if (!(await ensureZohoConnectedForApplication(req, res, appId))) {
    return;
  }

  try {
    const result = await runDryRun(appId, {
      headless: req.body?.headless !== undefined ? req.body.headless : undefined,
      timeoutMs: req.body?.timeoutMs ?? 30000,
      jobUrl: req.body?.jobUrl,
    });

    if (result.success) {
      log.info(`[Submissions Router] ✅ Dry-run succeeded for ${appId} (screenshot: ${result.screenshotUrl})`);
      res.status(200).json({
        success: true,
        applicationId: result.applicationId,
        screenshotUrl: result.screenshotUrl,
        summary: result.summary,
      });
    } else {
      log.error(`[Submissions Router] ❌ Dry-run failed for ${appId}: ${result.error}`);
      res.status(500).json({
        success: false,
        applicationId: result.applicationId,
        error: result.error || 'Dry-run failed.',
        summary: result.summary,
      });
    }
  } catch (err: unknown) {
    log.error(`[Submissions Router] ❌ Dry-run route error for ${appId}:`, err);
    res.status(500).json({
      success: false,
      error: 'Internal server error',
    });
  }
});

/**
 * POST /api/applications/:id/submit
 * Triggers a live automated submission with OTP detection.
 */
submissionsRouter.post('/:id/submit', async (req: Request, res: Response): Promise<void> => {
  const rawId = req.params.id;
  const appId = Array.isArray(rawId) ? rawId[0] : String(rawId || '');
  const isSync = req.query.sync === 'true' || req.body?.sync === true;
  const userEmail = (req as any).user?.email || req.body?.assignedCaEmail || undefined;
  log.info(
    `[Submissions Router] 🚀 POST /api/applications/${appId}/submit requested by ${userEmail || 'anonymous'} (isSync: ${isSync}, jobUrl: ${req.body?.jobUrl || 'auto'})`
  );

  void insertAuditEvent({
    actorEmail: userEmail,
    actorRole: resolveRole((req as any).user || userEmail),
    action: SUBMIT_CLICK_AUDIT_ACTION,
    targetType: 'application',
    targetId: appId,
    metadata: {
      jobUrl: req.body?.jobUrl || null,
      sync: isSync,
    },
  });

  if (await proxyToWorker(req, res, `/api/applications/${encodeURIComponent(appId)}/submit`)) {
    return;
  }

  if (!(await ensureZohoConnectedForApplication(req, res, appId))) {
    return;
  }

  const appRow = await getApplication(appId, req.body?.jobUrl);
  if (appRow) {
    if (appRow.submission_intent_at) {
      res.status(409).json({
        success: false,
        status: appRow.status,
        error: 'This application already has an unresolved submit attempt and cannot be retried automatically.',
      });
      return;
    }
    const isAdmin = ['admin', 'dev'].includes((req as any).user?.role);
    if (
      !isAdmin &&
      (req as any).user?.email &&
      appRow.assigned_ca_email !== null &&
      appRow.assigned_ca_email !== undefined &&
      appRow.assigned_ca_email.trim().toLowerCase() !==
        String((req as any).user.email).trim().toLowerCase()
    ) {
      res.status(403).json({ error: 'Access denied' });
      return;
    }
    if (appRow.status === 'RETRY') {
      res.status(400).json({
        success: false,
        status: 'RETRY',
        error: 'This application is awaiting an explicit operator retry.',
      });
      return;
    }
  }

  // Asynchronous queue insertion (default production flow - Phase V2-4c)
  if (!isSync) {
    log.info(`[API] Submit endpoint received → setting status to: QUEUED`);
    try {
      const { submissionOrder, application } = await enqueueApplication(appId, {
        assignedCaEmail: userEmail,
        jobUrl: req.body?.jobUrl,
      });

      log.info(`[API] Submit clicked → status = QUEUED (ready for queue daemon)`);
      log.info(
        `[Submissions Router] 📥 Application ${application.id || appId} queued (submission_order: ${submissionOrder}, ca: ${userEmail || 'none'})`
      );
      log.info(
        `[API] Status → QUEUED (application ${application.id || appId}, submission_order=${submissionOrder})`
      );

      const targetAppId = application.id || appId;
      try {
        await promoteSubmittedAiAnswers({
          applicationId: targetAppId,
          actor: userEmail,
        });
      } catch (promErr: any) {
        log.warn(
          `[Submissions Router] Non-blocking AI answer promotion failed for app ${targetAppId}: ${promErr?.message || promErr}`
        );
      }

      // Persist any manual or edited answers to candidate_qa_bank
      void persistApprovedAiAnswersToQaBank(
        application.applywizz_id || (application as any).applywizzId,
        application.resolved_fields || (application as any).resolvedFields
      );

      res.status(200).json({
        success: true,
        status: 'QUEUED',
        applicationId: application.id || appId,
        submissionOrder,
        message: `Application queued for submission (Order: ${submissionOrder}).`,
      });
      return;
    } catch (err: unknown) {
      log.error(`[Submissions Router] ❌ Enqueue error for ${appId}:`, err);
      res.status(500).json({
        success: false,
        status: 'FAILED',
        error: 'Internal server error',
      });
      return;
    }
  }

  // Synchronous execution fallback (when ?sync=true)
  try {
    if (!appRow?.id || !(await claimSynchronousSubmission(appRow.id))) {
      res.status(409).json({ success: false, status: appRow?.status || 'UNKNOWN', error: 'Application is not available for a new submission attempt.' });
      return;
    }
    const result = await dispatchSynchronousSubmission(
      appRow,
      appId,
      {
        headless: req.body?.headless !== undefined ? req.body.headless : true,
        timeoutMs: req.body?.timeoutMs ?? 30000,
        confirmationTimeoutMs: req.body?.confirmationTimeoutMs,
        jobUrl: req.body?.jobUrl,
      },
      {
        greenhouse: (applicationId, options) => runLiveSubmit(applicationId, options),
        ashby: (application, options) => submitAshbyApplication(application, { headless: options.headless }),
        lever: (application, options) => submitLeverApplication(application, { headless: options.headless }),
      },
    );

    if (result.status === 'APPLIED') {
      await updateStatus(appId, 'APPLIED', {
        proof_web_url: result.proofWebUrl,
        proof_captured_at: result.proofCapturedAt,
        job_url: req.body?.jobUrl,
      }).catch(() => {});

      const targetAppId = result.applicationId || appId;
      try {
        await promoteSubmittedAiAnswers({
          applicationId: targetAppId,
          actor: userEmail,
        });
      } catch (promErr: any) {
        log.warn(
          `[Submissions Router] Non-blocking AI answer promotion failed for app ${targetAppId}: ${promErr?.message || promErr}`
        );
      }

      if (appRow) {
        void persistApprovedAiAnswersToQaBank(
          appRow.applywizz_id || (appRow as any).applywizzId,
          appRow.resolved_fields || (appRow as any).resolvedFields
        );
      }

      res.status(200).json({
        success: true,
        status: result.status,
        applicationId: result.applicationId,
        proofWebUrl: result.proofWebUrl,
        proofCapturedAt: result.proofCapturedAt,
        summary: result.summary,
      });
    } else if (result.status === 'EMAIL_PROOF_PENDING') {
      const targetAppId = result.applicationId || appId;
      try {
        await promoteSubmittedAiAnswers({
          applicationId: targetAppId,
          actor: userEmail,
        });
      } catch (promErr: any) {
        log.warn(
          `[Submissions Router] Non-blocking AI answer promotion failed for app ${targetAppId}: ${promErr?.message || promErr}`
        );
      }

      if (appRow) {
        void persistApprovedAiAnswersToQaBank(
          appRow.applywizz_id || (appRow as any).applywizzId,
          appRow.resolved_fields || (appRow as any).resolvedFields
        );
      }

      res.status(200).json({
        success: true,
        status: 'EMAIL_PROOF_PENDING',
        applicationId: result.applicationId,
        proofWebUrl: result.proofWebUrl,
        proofCapturedAt: result.proofCapturedAt,
        message: 'Web submission confirmed. Polling Zoho Mail for confirmation email proof (up to 10 minutes).',
        summary: result.summary,
      });
    } else if (result.status === 'OTP_REQUIRED') {
      res.status(202).json({
        success: false,
        status: result.status,
        applicationId: result.applicationId,
        requiresOtp: true,
        message: 'OTP verification required. Enter code in dashboard or call /api/applications/:id/submit-otp.',
        summary: result.summary,
      });
    } else if (result.status === 'QUEUED') {
      res.status(202).json({
        success: false,
        status: 'QUEUED',
        applicationId: result.applicationId,
        message: 'Submission queued.',
        summary: result.summary,
      });
    } else if (result.submissionIntentAttempted || result.submitClicked) {
      res.status(202).json({
        success: false,
        status: 'APPLYING',
        applicationId: result.applicationId,
        error: result.errorMessage || 'Submission may have reached the employer and is held for review.',
        proofFailedUrl: result.proofFailedUrl,
      });
    } else {
      const failReason = result.errorMessage || 'Submission failed.';
      await updateStatus(appId, 'RETRY', {
        error_message: failReason,
        proof_failed_url: result.proofFailedUrl,
        proof_failed_captured_at: result.proofFailedCapturedAt,
        job_url: req.body?.jobUrl,
      }).catch(() => {});

      res.status(500).json({
        success: false,
        status: 'RETRY',
        applicationId: result.applicationId,
        error: failReason,
        proofFailedUrl: result.proofFailedUrl,
        proofFailedCapturedAt: result.proofFailedCapturedAt,
        summary: result.summary,
      });
    }
  } catch (err: unknown) {
    const errMessage = err instanceof Error ? err.message : String(err);
    log.error(`[Submissions Router] ❌ Submit route error for ${appId}:`, err);
    const current = await getApplication(appId, req.body?.jobUrl).catch(() => null);
    const disposition = synchronousFailureDisposition(current?.status);
    res.status(disposition.httpStatus).json({
      success: false,
      status: disposition.status,
      applicationId: current?.id || appRow?.id || appId,
      error: errMessage || 'Submission outcome is uncertain and is held for review.',
    });
  }
});

/**
 * POST /api/applications/:id/submit-otp
 * Fills the OTP field on a paused session, submits verification, and completes if confirmed.
 */
submissionsRouter.post('/:id/submit-otp', async (req: Request, res: Response): Promise<void> => {
  const rawId = req.params.id;
  const appId = Array.isArray(rawId) ? rawId[0] : String(rawId || '');
  const otp = req.body?.otp;
  const timeoutMs = req.body?.timeoutMs ?? 30000;

  if (!otp || typeof otp !== 'string' || !otp.trim()) {
    res.status(400).json({
      success: false,
      error: 'Missing required body field: otp (string).',
    });
    return;
  }

  if (await proxyToWorker(req, res, `/api/internal/applications/${encodeURIComponent(appId)}/submit-otp`)) {
    return;
  }

  otpResolutionService.cancel(appId);
  const pausedSession = resolvePausedSession(appId);
  if (!pausedSession) {
    res.status(404).json({
      success: false,
      error: 'No paused OTP session',
    });
    return;
  }

  try {
    const result = await submitOtpToPausedSession(appId, otp, {
      timeoutMs,
      confirmationTimeoutMs: req.body?.confirmationTimeoutMs,
      jobUrl: req.body?.jobUrl,
    });

    if (result.status === 'APPLIED' || result.status === 'EMAIL_PROOF_PENDING') {
      await updateStatus(appId, result.status, {
        proof_web_url: result.proofUrl || result.proofWebUrl,
        proof_captured_at: result.proofCapturedAt,
        job_url: req.body?.jobUrl,
      }).catch(() => {});

      const targetAppId = result.applicationId || appId;
      try {
        await promoteSubmittedAiAnswers({
          applicationId: targetAppId,
          actor: (req as any).user?.email || 'operator_otp',
        });
      } catch (promErr: any) {
        log.warn(
          `[Submissions Router] Non-blocking AI answer promotion failed for app ${targetAppId}: ${promErr?.message || promErr}`
        );
      }

      res.status(200).json({
        status: result.status,
        proofUrl: result.proofUrl,
        proofWebUrl: result.proofWebUrl,
        proofCapturedAt: result.proofCapturedAt,
        applicationId: result.applicationId,
        message: 'Application submitted successfully',
      });
      return;
    }

    const otpFailReason = result.errorMessage || 'OTP submission failed.';
    await updateStatus(appId, 'FAILED', {
      error_message: otpFailReason,
      proof_failed_url: result.proofFailedUrl,
      proof_failed_captured_at: result.proofFailedCapturedAt,
      job_url: req.body?.jobUrl,
    }).catch(() => {});

    res.status(200).json({
      status: 'FAILED',
      applicationId: result.applicationId,
      error: otpFailReason,
      proofFailedUrl: result.proofFailedUrl,
      proofFailedCapturedAt: result.proofFailedCapturedAt,
    });
  } catch (err: unknown) {
    const errMessage = err instanceof Error ? err.message : String(err);
    log.error(`[Submissions Router] ❌ Submit OTP route error for ${appId}:`, err);

    const isMissingSession = /no paused.*session/i.test(errMessage);
    if (isMissingSession) {
      res.status(404).json({
        success: false,
        error: 'No paused OTP session',
      });
      return;
    }

    await updateStatus(appId, 'FAILED', {
      error_message: errMessage || 'OTP submission failed.',
      job_url: req.body?.jobUrl,
    }).catch(() => {});

    res.status(200).json({
      status: 'FAILED',
      applicationId: appId,
      error: errMessage || 'OTP submission failed.',
    });
  }
});

/**
 * POST /api/applications/:id/capture-email-proof
 * Manually retries capturing confirmation email proof screenshot from Zoho Reader.
 */
submissionsRouter.post('/:id/capture-email-proof', async (req: Request, res: Response): Promise<void> => {
  const rawId = req.params.id;
  const appId = Array.isArray(rawId) ? rawId[0] : String(rawId || '');
  const jobUrl = req.body?.jobUrl;

  try {
    const app = await getApplication(appId, jobUrl);
    if (!app) {
      res.status(404).json({ success: false, error: `Application '${appId}' not found.` });
      return;
    }

    if (!app.proof_web_url) {
      res.status(400).json({
        success: false,
        error: 'Cannot capture email proof: web confirmation proof is missing.',
      });
      return;
    }

    if (app.proof_email_json) {
      const json = app.proof_email_json;
      res.status(200).json({
        success: true,
        alreadyCaptured: true,
        proofEmailJson: json,
        proof_email_json: json,
        proofEmailCapturedAt: app.proof_email_captured_at,
        emailProofStatus: 'captured',
      });
      return;
    }

    if (app.proof_email_url) {
      res.status(200).json({
        success: true,
        alreadyCaptured: true,
        legacyScreenshotOnly: true,
        proofEmailUrl: app.proof_email_url,
        proofEmailCapturedAt: app.proof_email_captured_at,
        emailProofStatus: 'captured',
      });
      return;
    }

    if (app.email_proof_status === 'pending') {
      res.status(409).json({
        success: false,
        error: 'Automatic email proof capture is currently in progress. Please wait.',
      });
      return;
    }

    log.info(`[Submissions Router] 📧 Manual email proof capture triggered for ${appId}`);
    const emailJson = await captureAndSaveEmailProof(app, {
      timeoutMs: req.body?.timeoutMs ?? 45000,
      isManual: true,
    });

    if (emailJson) {
      // Stop background poller since manual search succeeded
      emailProofPoller.stopPolling(appId);
      if (app.id) emailProofPoller.stopPolling(app.id);

      // Promote status to APPLIED if it was pending confirmation email
      await updateStatus(app.id || appId, 'APPLIED', {
        proof_email_json: emailJson,
        proof_email_captured_at: emailJson.received_at || new Date().toISOString(),
        email_proof_status: 'captured',
        job_url: app.job_url,
      });

      const updated = await getApplication(appId, jobUrl);
      res.status(200).json({
        success: true,
        status: 'APPLIED',
        proofEmailJson: emailJson,
        proof_email_json: emailJson,
        proofEmailCapturedAt: updated?.proof_email_captured_at || new Date().toISOString(),
        emailProofStatus: 'captured',
      });
    } else {
      res.status(422).json({
        success: false,
        error: 'Confirmation email not found in Zoho Mail inbox yet. If you recently submitted, please allow 1-2 minutes for email delivery and try again.',
        emailProofStatus: 'timed_out',
      });
    }
  } catch (err: unknown) {
    log.error(`[Submissions Router] ❌ Capture email proof error for ${appId}:`, err);
    res.status(500).json({
      success: false,
      error: 'Internal server error',
    });
  }
});

/**
 * GET /api/applications/:id/proof-url?kind=web|failed|dryrun|email
 * Returns a fresh signed URL for a private proof object (for dashboard <img> tags).
 */
submissionsRouter.get('/:id/proof-url', async (req: Request, res: Response): Promise<void> => {
  const rawId = req.params.id;
  const appId = Array.isArray(rawId) ? rawId[0] : String(rawId || '');
  const jobUrl =
    (typeof req.query.jobUrl === 'string' ? req.query.jobUrl : '') ||
    (typeof req.query.job_url === 'string' ? req.query.job_url : '');
  const kind = String(req.query.kind || 'web').toLowerCase();

  try {
    let app = await getApplication(appId, jobUrl);
    if (!app && isApplicationUuid(appId)) {
      app = await getApplication(appId);
    }

    let storageKey: string | null = null;
    if (app?.id && isApplicationUuid(app.id)) {
      storageKey = app.id;
    } else if (isApplicationUuid(appId)) {
      storageKey = appId;
    } else if (app?.applywizz_id && (jobUrl || app?.job_url)) {
      try {
        const dbApp = await getApplicationByCandidateAndJob(app.applywizz_id, jobUrl || app.job_url);
        if (dbApp?.id && isApplicationUuid(dbApp.id)) {
          storageKey = dbApp.id;
          if (!app) app = dbApp;
        }
      } catch {}
    }

    if (!storageKey) {
      storageKey = app?.id || appId || null;
    }

    if (!storageKey) {
      res.status(400).json({ error: 'Application record identifier missing; cannot resolve storage proof path.' });
      return;
    }

    let bucket = PROOFS_BUCKET;
    let objectPath = webProofStoragePath(storageKey);
    if (kind === 'failed') {
      bucket = PROOFS_FAILED_BUCKET;
      objectPath = failedProofStoragePath(storageKey);
    } else if (kind === 'email' || kind === 'mail') {
      bucket = PROOFS_MAIL_BUCKET;
      objectPath = emailProofStoragePath(storageKey);
    } else if (kind === 'dryrun' || kind === 'dry_run') {
      bucket = 'proofs_dry_run';
      objectPath = `dry-run/${storageKey}_dryrun.png`;
    } else if (kind !== 'web') {
      res.status(400).json({ error: `Invalid kind '${kind}'. Use web, failed, dryrun, or email.` });
      return;
    }

    const expiresIn = 86400;
    let signedUrl = await getSignedProofUrl(bucket, objectPath, expiresIn);

    // Fallback: if not found under storageKey and candidate has applywizz_id, try that path
    if (!signedUrl && app?.applywizz_id && storageKey !== app.applywizz_id) {
      let altPath = webProofStoragePath(app.applywizz_id);
      if (kind === 'failed') altPath = failedProofStoragePath(app.applywizz_id);
      else if (kind === 'email' || kind === 'mail') altPath = emailProofStoragePath(app.applywizz_id);
      else if (kind === 'dryrun' || kind === 'dry_run') altPath = `dry-run/${app.applywizz_id}_dryrun.png`;
      signedUrl = await getSignedProofUrl(bucket, altPath, expiresIn);
    }

    if (!signedUrl) {
      log.warn(
        `[Submissions Router] Proof URL unavailable kind=${kind} bucket=${bucket} path=${objectPath} application=${storageKey}`
      );
      res.status(404).json({ error: `No signed URL available for ${kind} proof.` });
      return;
    }

    res.status(200).json({
      kind: kind === 'mail' ? 'email' : kind,
      url: signedUrl,
      expiresIn,
      applicationId: app?.id || storageKey,
    });
  } catch (err: unknown) {
    log.error(`[Submissions Router] ❌ proof-url error for ${appId}:`, err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * GET /api/applications/:id/proof-image?kind=web|failed|dryrun|email&jobUrl=...
 * Proxies and streams the proof image directly to the client (immune to client CORS or token expiry).
 */
submissionsRouter.get('/:id/proof-image', async (req: Request, res: Response): Promise<void> => {
  const rawId = req.params.id;
  const appId = Array.isArray(rawId) ? rawId[0] : String(rawId || '');
  const jobUrl =
    (typeof req.query.jobUrl === 'string' ? req.query.jobUrl : '') ||
    (typeof req.query.job_url === 'string' ? req.query.job_url : '');
  const kind = String(req.query.kind || 'web').toLowerCase();
  const queryToken = typeof req.query.token === 'string' ? req.query.token.trim() : '';

  if (!['web', 'failed', 'dryrun', 'dry_run', 'email', 'mail'].includes(kind)) {
    res.status(400).json({ error: `Invalid kind '${kind}'. Use web, failed, dryrun, or email.` });
    return;
  }

  if (!(req as any).user && queryToken && isSupabaseConfigured()) {
    const nativeDecoded = verifyUserJwt(queryToken, config.JWT_SECRET);
    if (nativeDecoded?.email) {
      (req as any).user = nativeDecoded;
    } else {
      try {
        const supabase = getDbClient();
        if ((supabase as any)?.auth?.getUser) {
          const { data, error } = await supabase.auth.getUser(queryToken);
          if (!error && data?.user) {
            (req as any).user = data.user;
          }
        }
      } catch {}
    }
  }

  try {
    let app = await getApplication(appId, jobUrl);
    if (!app && isApplicationUuid(appId)) {
      app = await getApplication(appId);
    }

    let storageKey: string | null = null;
    if (app?.id && isApplicationUuid(app.id)) {
      storageKey = app.id;
    } else if (isApplicationUuid(appId)) {
      storageKey = appId;
    } else if (app?.applywizz_id && (jobUrl || app?.job_url)) {
      try {
        const dbApp = await getApplicationByCandidateAndJob(app.applywizz_id, jobUrl || app.job_url);
        if (dbApp?.id && isApplicationUuid(dbApp.id)) {
          storageKey = dbApp.id;
          if (!app) app = dbApp;
        }
      } catch {}
    }

    if (!storageKey) {
      storageKey = app?.id || appId || null;
    }

    if (!storageKey) {
      res.status(400).json({ error: 'Application record identifier missing.' });
      return;
    }

    let bucket = PROOFS_BUCKET;
    let objectPath = webProofStoragePath(storageKey);
    if (kind === 'failed') {
      bucket = PROOFS_FAILED_BUCKET;
      objectPath = failedProofStoragePath(storageKey);
    } else if (kind === 'email' || kind === 'mail') {
      bucket = PROOFS_MAIL_BUCKET;
      objectPath = emailProofStoragePath(storageKey);
    } else if (kind === 'dryrun' || kind === 'dry_run') {
      bucket = 'proofs_dry_run';
      objectPath = `dry-run/${storageKey}_dryrun.png`;
    }

    let buffer = await downloadProofBuffer(bucket, objectPath);
    if (!buffer && app?.applywizz_id && storageKey !== app.applywizz_id) {
      let altPath = webProofStoragePath(app.applywizz_id);
      if (kind === 'failed') altPath = failedProofStoragePath(app.applywizz_id);
      else if (kind === 'email' || kind === 'mail') altPath = emailProofStoragePath(app.applywizz_id);
      else if (kind === 'dryrun' || kind === 'dry_run') altPath = `dry-run/${app.applywizz_id}_dryrun.png`;
      buffer = await downloadProofBuffer(bucket, altPath);
    }

    if (!buffer) {
      log.warn(
        `[Submissions Router] Proof image unavailable kind=${kind} bucket=${bucket} path=${objectPath} application=${storageKey}`
      );
      res.status(404).json({ error: `Proof image not found for ${kind}.` });
      return;
    }

    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.status(200).send(buffer);
  } catch (err: unknown) {
    log.error(`[Submissions Router] ❌ proof-image error for ${appId}:`, err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * GET /api/applications/:id/proof
 * Retrieves proof screenshot URL and capture metadata for an application.
 */
submissionsRouter.get('/:id/proof', async (req: Request, res: Response): Promise<void> => {
  const rawId = req.params.id;
  const appId = Array.isArray(rawId) ? rawId[0] : String(rawId || '');
  const jobUrl =
    (typeof req.query.jobUrl === 'string' ? req.query.jobUrl : '') ||
    (typeof req.query.job_url === 'string' ? req.query.job_url : '');

  try {
    let app = await getApplication(appId, jobUrl);
    if (!app && isApplicationUuid(appId)) {
      app = await getApplication(appId);
    }
    if (!app) {
      res.status(404).json({ error: `Application '${appId}' not found.` });
      return;
    }

    app = await hydrateApplicationProofUrls(app);

    if (!app.proof_web_url) {
      res.status(404).json({
        error: `No confirmation proof screenshot available for application '${appId}'.`,
        status: app.status,
      });
      return;
    }

    res.status(200).json({
      applicationId: app.id,
      applywizzId: app.applywizz_id,
      jobUrl: app.job_url,
      status: app.status,
      proofWebUrl: app.proof_web_url,
      proofCapturedAt: app.proof_captured_at,
      proofEmailUrl: app.proof_email_url,
      proofEmailCapturedAt: app.proof_email_captured_at,
      emailProofStatus: app.email_proof_status || (app.proof_email_url ? 'captured' : (app.proof_web_url ? 'timed_out' : null)),
      emailProofAttemptedAt: app.email_proof_attempted_at,
    });
  } catch (err: unknown) {
    log.error(`[Submissions Router] ❌ Proof route error for ${appId}:`, err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

export default submissionsRouter;
