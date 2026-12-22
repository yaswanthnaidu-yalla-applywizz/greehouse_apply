/**
 * @fileoverview Express Router for Candidate Applications and Field Modifications (V2).
 *
 * Endpoints:
 * - PATCH /api/applications/:id/fields/:fieldId: Modifies field value, updates DB, and saves to candidate_qa_bank (source: 'manual').
 * - GET /api/applications/:id: Retrieves single application record.
 */

import { Router, Request, Response } from 'express';
import {
  applyCreatedAtRangeFilter,
  getApplication,
  updateResolvedFields,
  getRecentNotifications,
  upsertApplication,
  updateStatus,
  serializeApplicationDto,
  hydrateAndPersistApplicationFields,
  retryFailedApplication,
  IN_FLIGHT_STATUSES,
  type ApplicationRow,
  type ApplicationStatus,
} from '../../db/applications.js';
import { upsertAnswer } from '../../db/qaBank.js';
import { getDbClient, isSupabaseConfigured } from '../../db/client.js';
import { generateFingerprint } from '../../resolver/fingerprint.js';
import { normalizeOperatorErrorMessage } from '../../operator/operatorErrorMessages.js';
import { wsManager } from '../ws.js';
import { getAuthenticatedCaEmail } from '../workHistoryAuth.js';
import type { AuthenticatedRequest } from '../middleware/auth.js';
import {
  applicationAssignedCaAllowed,
  resolveViewAsOperatorManagerEmail,
  resolveManagerViewAsOperatorScope,
  resolveRequestAppRole,
} from '../managerTeamScope.js';
import { isUserAdmin } from './auth.js';
import { parseDashboardCreatedAtRange } from '../dashboardDateRange.js';
import type { ResolvedField } from '../../types/index.js';
import { createLogger } from '../../utils/logger.js';
import path from 'path';
import {
  uploadOperatorFieldFile,
  sanitizeUploadFilename,
  syncUploadedResumeToProfile,
} from '../../db/storage.js';
import {
  applicationRowHasPersistedResolution,
  filterOperatorApplicationJobs,
} from '../../dashboard/candidateQueueFilter.js';
import { APPLICATION_SUMMARY_COLUMNS } from '../types/applicationDtos.js';
import { requireAuth } from '../middleware/auth.js';
import axios from 'axios';
import { isSandboxTestMode } from '../../config/sandboxTestMode.js';

const log = createLogger('Applications');

/**
 * Broadcasts status change event cross-service or locally to dashboard WebSockets.
 */
export async function broadcastApplicationStatusChange(event: {
  appId: string;
  status: string;
  timestamp?: string;
  [key: string]: any;
}): Promise<void> {
  const { appId, status, timestamp, ...rest } = event;
  const message = {
    type: 'APPLICATION_STATUS_CHANGED' as const,
    appId,
    status,
    timestamp: timestamp || new Date().toISOString(),
    ...rest,
  };

  const targetServiceUrl =
    process.env.WEB_SERVICE_URL ||
    (process.env.WORKER_SERVICE_URL
      ? process.env.WORKER_SERVICE_URL.replace('worker', 'main').replace('worker', 'greehouse_apply')
      : undefined);

  if (!isSandboxTestMode() && targetServiceUrl && process.env.ENABLE_QUEUE_WORKER === 'true') {
    try {
      await axios.post(`${targetServiceUrl}/api/internal/ws-broadcast`, message, { timeout: 5000 });
      return;
    } catch (err: any) {
      log.warn(`[Applications Router] ⚠️ Failed to forward status change to ${targetServiceUrl}: ${err.message}`);
    }
  }

  wsManager.broadcast(message);
}

export const applicationsRouter = Router();

/** Statuses where a worker already owns the application; requeueing would duplicate the submission. */
const ALLOWED_UPLOAD_EXTENSIONS = new Set(['.pdf', '.docx', '.doc']);
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MB

/**
 * POST /api/applications/:id/fields/:fieldId/upload
 * Uploads a document (resume, cover letter, etc.) for a specific application form field.
 *
 * Request Body:
 * {
 *   "filename": "MyResume.pdf",
 *   "fileBase64": "JVBERi0xLjQK...",
 *   "mimeType"?: "application/pdf",
 *   "jobUrl"?: "https://..."
 * }
 */
applicationsRouter.post('/:id/fields/:fieldId/upload', async (req: Request, res: Response): Promise<void> => {
  const rawAppId = req.params.id;
  const rawFieldId = req.params.fieldId;
  const appId = Array.isArray(rawAppId) ? rawAppId[0] : String(rawAppId || '');
  const fieldId = Array.isArray(rawFieldId) ? rawFieldId[0] : String(rawFieldId || '');

  const { filename, fileBase64, mimeType } = req.body || {};
  const reqJobUrl = (req.body?.jobUrl as string) || (req.query?.jobUrl as string) || (req.query?.job_url as string);

  if (!filename || typeof filename !== 'string') {
    res.status(400).json({ error: 'Request body must contain a string "filename".' });
    return;
  }

  if (!fileBase64 || typeof fileBase64 !== 'string') {
    res.status(400).json({ error: 'Request body must contain a base64 string "fileBase64".' });
    return;
  }

  const ext = path.extname(filename).toLowerCase();
  if (!ALLOWED_UPLOAD_EXTENSIONS.has(ext)) {
    res.status(400).json({
      error: `Invalid file extension "${ext}". Only .pdf, .docx, and .doc files are permitted.`,
    });
    return;
  }

  let buffer: Buffer;
  try {
    buffer = Buffer.from(fileBase64, 'base64');
  } catch (err: any) {
    res.status(400).json({ error: 'Failed to decode base64 file data.' });
    return;
  }

  if (buffer.length === 0) {
    res.status(400).json({ error: 'Uploaded file is empty.' });
    return;
  }

  if (buffer.length > MAX_UPLOAD_BYTES) {
    res.status(413).json({ error: `File exceeds the 10 MB limit (${(buffer.length / (1024 * 1024)).toFixed(2)} MB).` });
    return;
  }

  try {
    // 1. Fetch application
    let application: any = await getApplication(appId, reqJobUrl);

    if (!application && isSupabaseConfigured()) {
      const supabase = getDbClient();
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(appId);
      let query = supabase.from('gh_candidate_applications').select('*');
      if (isUuid) {
        query = query.eq('id', appId);
      } else {
        const candidateId = appId.includes('_') ? appId.split('_')[0] : appId;
        query = query.eq('applywizz_id', candidateId);
        if (reqJobUrl) query = query.eq('job_url', reqJobUrl);
      }
      const { data } = await query
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      application = data;
    }

    if (!application) {
      res.status(404).json({ error: `Application '${appId}' not found.` });
      return;
    }

    const userRole = String((req as any).user?.role || '').trim().toLowerCase();
    const isAdmin = ['admin', 'dev'].includes(userRole);
    const isOperator = userRole === 'operator' || userRole === 'ca';
    if (
      !isAdmin &&
      !isOperator &&
      (req as any).user &&
      application.assigned_ca_email !== null &&
      application.assigned_ca_email !== undefined &&
      application.assigned_ca_email.trim().toLowerCase() !== String((req as any).user.email || '').trim().toLowerCase()
    ) {
      res.status(403).json({ error: 'Access denied' });
      return;
    }

    const candidateId =
      application?.applywizz_id ||
      application?.applywizzId ||
      (appId.includes('_') ? appId.split('_')[0] : appId);

    // 2. Upload file
    const effectiveMime = mimeType || (ext === '.pdf' ? 'application/pdf' : 'application/octet-stream');
    const { storagePath, url } = await uploadOperatorFieldFile(
      candidateId,
      application.id || appId,
      fieldId,
      filename,
      buffer,
      effectiveMime
    );

    // 3. Update resolved_fields
    const resolvedFields: ResolvedField[] = Array.isArray(application.resolved_fields)
      ? [...application.resolved_fields]
      : Array.isArray(application.resolvedFields)
      ? [...application.resolvedFields]
      : [];

    let targetFieldIndex = resolvedFields.findIndex(
      (f) => f.fieldId === fieldId || f.name === fieldId
    );

    const safeName = sanitizeUploadFilename(filename);
    const metadata = {
      filename: safeName,
      storagePath,
      url,
      isOperatorUploaded: true,
      uploadedAt: new Date().toISOString(),
      size: buffer.length,
    };

    let updatedField: ResolvedField;
    if (targetFieldIndex !== -1) {
      const existing = resolvedFields[targetFieldIndex];
      updatedField = {
        ...existing,
        type: 'file',
        value: storagePath,
        source: 'manual',
        isEdited: true,
        confidence: 1.0,
        metadata: {
          ...(existing.metadata || {}),
          ...metadata,
        },
      };
      resolvedFields[targetFieldIndex] = updatedField;
    } else {
      updatedField = {
        fieldId,
        name: fieldId,
        type: 'file',
        label: fieldId,
        value: storagePath,
        source: 'manual',
        resolvedByTier: 1,
        confidence: 1.0,
        isEdited: true,
        metadata,
      };
      resolvedFields.push(updatedField);
    }

    const finalJobUrl = reqJobUrl || application.job_url || application.jobUrl;
    await updateResolvedFields(application.id || appId, resolvedFields, {
      has_manual_edits: true,
      reviewed_at: new Date().toISOString(),
      job_url: finalJobUrl,
      applywizz_id: candidateId,
    });

    // 4. If resume field, sync to profile fallback
    const isResume =
      fieldId === 'resume' ||
      /resume|cv\b/i.test(fieldId) ||
      /resume|cv\b/i.test(String(updatedField.label || ''));
    if (isResume) {
      await syncUploadedResumeToProfile(candidateId, storagePath);
    }

    log.info(`[API] Operator uploaded file for field '${fieldId}' on application '${appId}': ${storagePath}`);
    res.json(updatedField);
  } catch (err: any) {
    log.error(`[API] Failed to upload operator field file: ${err.message}`);
    res.status(500).json({ error: err.message || 'Internal server error during file upload.' });
  }
});

/**
 * PATCH /api/applications/:id/fields/:fieldId
 * Modifies an individual form field answer.
 *
 * Request Body:
 * { "value": "New manual answer", "jobUrl"?: "https://..." }
 *
 * Actions:
 * 1. Validates value
 * 2. Persists updated resolved_fields to Supabase via upsertApplication() and updateResolvedFields()
 * 3. Writes to candidate_qa_bank with source: 'manual'
 * 4. Returns the updated ResolvedField
 */
applicationsRouter.patch('/:id/fields/:fieldId', async (req: Request, res: Response): Promise<void> => {
  const rawAppId = req.params.id;
  const rawFieldId = req.params.fieldId;
  const appId = Array.isArray(rawAppId) ? rawAppId[0] : String(rawAppId || '');
  const fieldId = Array.isArray(rawFieldId) ? rawFieldId[0] : String(rawFieldId || '');

  const { value } = req.body;
  const reqJobUrl = (req.body?.jobUrl as string) || (req.query?.jobUrl as string) || (req.query?.job_url as string);

  if (typeof value !== 'string') {
    res.status(400).json({ error: 'Request body must contain a string "value".' });
    return;
  }

  const trimmedValue = value.trim();

  try {
    // 1. Fetch application
    let application: any = await getApplication(appId, reqJobUrl);

    if (!application && isSupabaseConfigured()) {
      const supabase = getDbClient();
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(appId);
      let query = supabase.from('gh_candidate_applications').select('*');
      if (isUuid) {
        query = query.eq('id', appId);
      } else {
        const candidateId = appId.includes('_') ? appId.split('_')[0] : appId;
        query = query.eq('applywizz_id', candidateId);
        if (reqJobUrl) query = query.eq('job_url', reqJobUrl);
      }
      const { data } = await query
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      application = data;
    }

    if (!application) {
      res.status(404).json({ error: `Application '${appId}' not found.` });
      return;
    }

    const userRole = String((req as any).user?.role || '').trim().toLowerCase();
    const isAdmin = ['admin', 'dev'].includes(userRole);
    const isOperator = userRole === 'operator' || userRole === 'ca';
    if (
      !isAdmin &&
      !isOperator &&
      (req as any).user &&
      application.assigned_ca_email !== null &&
      application.assigned_ca_email !== undefined &&
      application.assigned_ca_email.trim().toLowerCase() !== String((req as any).user.email || '').trim().toLowerCase()
    ) {
      res.status(403).json({ error: 'Access denied' });
      return;
    }

    // 2. Locate and update the target field in resolved_fields JSONB array
    const resolvedFields: ResolvedField[] = Array.isArray(application.resolved_fields)
      ? [...application.resolved_fields]
      : Array.isArray(application.resolvedFields)
      ? [...application.resolvedFields]
      : [];

    let targetFieldIndex = resolvedFields.findIndex(
      (f) => f.fieldId === fieldId || f.name === fieldId
    );

    let updatedField: ResolvedField;

    if (targetFieldIndex !== -1) {
      const existing = resolvedFields[targetFieldIndex];
      updatedField = {
        ...existing,
        value: trimmedValue,
        source: 'manual',
        isEdited: true,
        confidence: 1.0,
      };
      resolvedFields[targetFieldIndex] = updatedField;
    } else {
      // If field not yet present in snapshot, create it
      updatedField = {
        fieldId,
        name: fieldId,
        type: 'text',
        label: fieldId,
        value: trimmedValue,
        source: 'manual',
        resolvedByTier: 1,
        confidence: 1.0,
        isEdited: true,
      };
      resolvedFields.push(updatedField);
    }

    const targetJobUrl = reqJobUrl || application.job_url || application.jobUrl;
    const targetApplywizzId = application.applywizz_id || application.applywizzId || (appId.includes('_') ? appId.split('_')[0] : appId);

    // 3. Persist updated resolved_fields immediately to Supabase via upsertApplication()
    const savedApp = await upsertApplication({
      id: application.id,
      applywizz_id: targetApplywizzId,
      job_url: targetJobUrl,
      company_name: application.company_name || application.companyName,
      job_title: application.job_title || application.jobTitle,
      status: application.status || 'READY_FOR_REVIEW',
      resolved_fields: resolvedFields,
      has_manual_edits: true,
      reviewed_at: new Date().toISOString(),
    });

    // Also update resolved fields in DB
    await updateResolvedFields(savedApp.id || application.id, resolvedFields, {
      has_manual_edits: true,
      reviewed_at: new Date().toISOString(),
      job_url: targetJobUrl,
      applywizz_id: targetApplywizzId,
    });

    // 4. Save to candidate_qa_bank with source: 'manual' for persistent memory
    const fingerprint = generateFingerprint(updatedField.label, updatedField.type);

    try {
      await upsertAnswer({
        applywizz_id: targetApplywizzId,
        question_fingerprint: fingerprint,
        question_label: updatedField.label,
        field_type: updatedField.type,
        value: trimmedValue,
        source: 'manual',
        confidence: 1.0,
      });
      log.info(
        `[Applications Router] ✍️ Saved manual edit to candidate_qa_bank: candidate=${targetApplywizzId}, field=${updatedField.label}`
      );
    } catch (qaErr: any) {
      log.warn(`[Applications Router] ⚠️ QA bank upsert warning: ${qaErr.message}`);
    }

    res.json(updatedField);
  } catch (err: unknown) {
    log.error('[Applications Router] ❌ Unexpected error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * PATCH /api/applications/:id/status
 * Updates application status (APPLYING, APPLIED, FAILED, OTP_REQUIRED, QUEUED, etc.)
 * and immediately persists to Supabase.
 */
applicationsRouter.patch('/:id/status', async (req: Request, res: Response): Promise<void> => {
  const rawAppId = req.params.id;
  const appId = Array.isArray(rawAppId) ? rawAppId[0] : String(rawAppId || '');
  const {
    status,
    jobUrl,
    error_message,
    errorMessage,
    proof_web_url,
    proofWebUrl,
    proof_captured_at,
    proofCapturedAt,
    dry_run_screenshot_url,
    dryRunScreenshotUrl,
    screenshotUrl,
    proof_failed_url,
    proofFailedUrl,
    proof_failed_captured_at,
    proofFailedCapturedAt,
    proof_email_url,
    proofEmailUrl,
    proof_email_captured_at,
    proofEmailCapturedAt,
    proof_email_json,
    proofEmailJson,
    email_proof_status,
    emailProofStatus,
    email_proof_attempted_at,
    emailProofAttemptedAt,
  } = req.body;

  if (!status) {
    res.status(400).json({ error: 'Missing status in request body.' });
    return;
  }

  try {
    const targetJobUrl = jobUrl || (req.query.jobUrl as string) || (req.query.job_url as string);
    let application: any = await getApplication(appId, targetJobUrl);
    if (!application && isSupabaseConfigured()) {
      const supabase = getDbClient();
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(appId);
      let query = supabase.from('gh_candidate_applications').select('*');
      if (isUuid) {
        query = query.eq('id', appId);
      } else {
        const candidateId = appId.includes('_') ? appId.split('_')[0] : appId;
        query = query.eq('applywizz_id', candidateId);
        if (targetJobUrl) query = query.eq('job_url', targetJobUrl);
      }
      const { data } = await query.order('created_at', { ascending: false }).limit(1).maybeSingle();
      application = data;
    }

    if (application) {
      const isAdmin = ['admin', 'dev'].includes((req as any).user?.role);
      if (
        !isAdmin &&
        (req as any).user?.email &&
        application.assigned_ca_email !== null &&
        application.assigned_ca_email !== undefined &&
        application.assigned_ca_email.trim().toLowerCase() !== String((req as any).user.email).trim().toLowerCase()
      ) {
        res.status(403).json({ error: 'Access denied' });
        return;
      }
    }

    const targetAppId = application?.id || appId;
    const finalJobUrl = targetJobUrl || application?.job_url || application?.jobUrl;
    const finalApplywizz = application?.applywizz_id || application?.applywizzId || (appId.includes('_') ? appId.split('_')[0] : appId);

    const resolvedErrorMessage = error_message !== undefined ? error_message : errorMessage;
    const resolvedProofWebUrl = proof_web_url !== undefined ? proof_web_url : proofWebUrl;
    const resolvedProofCapturedAt = proof_captured_at !== undefined ? proof_captured_at : proofCapturedAt;
    const resolvedDryRunUrl = dry_run_screenshot_url !== undefined ? dry_run_screenshot_url : (dryRunScreenshotUrl !== undefined ? dryRunScreenshotUrl : screenshotUrl);
    const resolvedProofFailedUrl = proof_failed_url !== undefined ? proof_failed_url : proofFailedUrl;
    const resolvedProofFailedCapturedAt = proof_failed_captured_at !== undefined ? proof_failed_captured_at : proofFailedCapturedAt;
    const resolvedProofEmailUrl = proof_email_url !== undefined ? proof_email_url : proofEmailUrl;
    const resolvedProofEmailCapturedAt = proof_email_captured_at !== undefined ? proof_email_captured_at : proofEmailCapturedAt;
    const resolvedProofEmailJson = proof_email_json !== undefined ? proof_email_json : proofEmailJson;
    const resolvedEmailProofStatus = email_proof_status !== undefined ? email_proof_status : emailProofStatus;
    const resolvedEmailProofAttemptedAt = email_proof_attempted_at !== undefined ? email_proof_attempted_at : emailProofAttemptedAt;

    let effectiveStatus = status as ApplicationStatus;
    const currentStatus = (application?.status || '') as ApplicationStatus;
    if (status === 'QUEUED' || status === 'APPLYING') {
      if (currentStatus === 'APPLIED' || IN_FLIGHT_STATUSES.includes(currentStatus)) {
        // The dashboard echoes the status it polled, which would otherwise requeue a
        // submission a worker is still running (duplicate submissions).
        log.info(
          `[API] Skipping requeue for ${targetAppId} — already completed or in flight (${currentStatus})`
        );
        effectiveStatus = currentStatus;
      } else if (status === 'APPLYING') {
        log.info(`[API] Submit endpoint received → setting status to: QUEUED (was: APPLYING)`);
        effectiveStatus = 'QUEUED';
      } else {
        // Direct PATCH with QUEUED outside submit endpoint: preserve currentStatus unless operator re-submits
        log.info(`[API] Direct PATCH with status=QUEUED ignored for ${targetAppId} (use /submit)`);
        effectiveStatus = currentStatus || 'READY_FOR_REVIEW';
      }
    }
    log.info(`[API] Status → ${effectiveStatus} (PATCH /applications/${appId})`);

    const statusChanged = await updateStatus(targetAppId, effectiveStatus, {
      proof_web_url: resolvedProofWebUrl,
      proof_captured_at: resolvedProofCapturedAt,
      proof_failed_url: resolvedProofFailedUrl,
      proof_failed_captured_at: resolvedProofFailedCapturedAt,
      proof_email_url: resolvedProofEmailUrl,
      proof_email_json: resolvedProofEmailJson,
      proof_email_captured_at: resolvedProofEmailCapturedAt,
      email_proof_status: resolvedEmailProofStatus,
      email_proof_attempted_at: resolvedEmailProofAttemptedAt,
      dry_run_screenshot_url: resolvedDryRunUrl,
      error_message: resolvedErrorMessage,
      job_url: finalJobUrl,
    });

    if (finalApplywizz && finalJobUrl) {
      await upsertApplication({
        id: application?.id,
        applywizz_id: finalApplywizz,
        job_url: finalJobUrl,
        status: effectiveStatus,
        submission_order: application?.submission_order,
        assigned_ca_email: application?.assigned_ca_email,
        resolved_fields: application?.resolved_fields || application?.resolvedFields || [],
        proof_web_url: resolvedProofWebUrl || application?.proof_web_url || application?.proofWebUrl,
        proof_captured_at: resolvedProofCapturedAt || application?.proof_captured_at || application?.proofCapturedAt,
        proof_failed_url: resolvedProofFailedUrl || application?.proof_failed_url || application?.proofFailedUrl,
        proof_failed_captured_at: resolvedProofFailedCapturedAt || application?.proof_failed_captured_at || application?.proofFailedCapturedAt,
        proof_email_url: resolvedProofEmailUrl || application?.proof_email_url || application?.proofEmailUrl,
        proof_email_json: resolvedProofEmailJson || application?.proof_email_json || application?.proofEmailJson,
        proof_email_captured_at: resolvedProofEmailCapturedAt || application?.proof_email_captured_at || application?.proofEmailCapturedAt,
        email_proof_status: resolvedEmailProofStatus || application?.email_proof_status || application?.emailProofStatus,
        email_proof_attempted_at: resolvedEmailProofAttemptedAt || application?.email_proof_attempted_at || application?.emailProofAttemptedAt,
        dry_run_screenshot_url: resolvedDryRunUrl || application?.dry_run_screenshot_url || application?.dryRunScreenshotUrl,
        error_message: resolvedErrorMessage !== undefined ? resolvedErrorMessage : application?.error_message,
      });
    }

    if (statusChanged) {
      broadcastApplicationStatusChange({
        appId: targetAppId,
        status: effectiveStatus,
        timestamp: new Date().toISOString(),
        jobUrl: finalJobUrl,
        applywizzId: finalApplywizz,
      }).catch(() => {});
    }

    // Emit WebSocket event on worker failure for instant UI notification
    if (status === 'FAILED' && statusChanged) {
      const failReason = normalizeOperatorErrorMessage(
        resolvedErrorMessage || application?.error_message,
        'FAILED'
      );
      const failEvent = {
        type: 'APPLICATION_FAILED' as const,
        appId: targetAppId,
        reason: failReason,
        timestamp: new Date().toISOString(),
        jobUrl: finalJobUrl,
        applywizzId: finalApplywizz,
        companyName: application?.company_name || application?.companyName,
        jobTitle: application?.job_title || application?.jobTitle,
        proofFailedUrl: resolvedProofFailedUrl || application?.proof_failed_url || application?.proofFailedUrl,
      };

      const targetServiceUrl =
        process.env.WEB_SERVICE_URL ||
        (process.env.WORKER_SERVICE_URL
          ? process.env.WORKER_SERVICE_URL.replace('worker', 'main').replace('worker', 'greehouse_apply')
          : undefined);

      if (!isSandboxTestMode() && targetServiceUrl && process.env.ENABLE_QUEUE_WORKER === 'true') {
        axios.post(`${targetServiceUrl}/api/internal/ws-broadcast`, failEvent, { timeout: 5000 }).catch((err: any) => {
          log.warn(`[Applications Router] ⚠️ Failed to forward failure event to ${targetServiceUrl}: ${err.message}`);
        });
      } else {
        wsManager.broadcast(failEvent);
      }
    }

    // Fetch latest hydrated application record and return full serialized DTO
    let updatedApp: any = await getApplication(targetAppId, finalJobUrl);
    if (!updatedApp && application) {
      updatedApp = {
        ...application,
        status: effectiveStatus,
        error_message: resolvedErrorMessage !== undefined ? resolvedErrorMessage : application.error_message,
        proof_failed_url: resolvedProofFailedUrl || application.proof_failed_url,
        proof_failed_captured_at: resolvedProofFailedCapturedAt || application.proof_failed_captured_at,
        proof_web_url: resolvedProofWebUrl || application.proof_web_url,
        proof_captured_at: resolvedProofCapturedAt || application.proof_captured_at,
      };
    }

    const companyName = updatedApp?.company_name || updatedApp?.companyName || application?.company_name || application?.companyName || null;
    const jobTitle = updatedApp?.job_title || updatedApp?.jobTitle || application?.job_title || application?.jobTitle || null;

    const serializedDto = updatedApp
      ? serializeApplicationDto(updatedApp, {
          applywizz_id: finalApplywizz,
          job_url: finalJobUrl,
          company_name: companyName,
          job_title: jobTitle,
          status,
        })
      : {
          success: true,
          status,
          applicationId: targetAppId,
          error_message: resolvedErrorMessage,
          errorMessage: resolvedErrorMessage,
        };

    res.json({
      success: true,
      applicationId: targetAppId,
      ...serializedDto,
    });
  } catch (err: unknown) {
    log.error(`[Applications Router] ❌ Failed to update status for ${appId}:`, err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * POST /api/applications/:id/approve
 * Persists resolved_fields and marks reviewed_at in Supabase immediately.
 */
applicationsRouter.post('/:id/approve', async (req: Request, res: Response): Promise<void> => {
  const rawAppId = req.params.id;
  const appId = Array.isArray(rawAppId) ? rawAppId[0] : String(rawAppId || '');
  const { resolved_fields, status, jobUrl, companyName, jobTitle } = req.body;

  try {
    const targetJobUrl = jobUrl || (req.query.jobUrl as string) || (req.query.job_url as string);
    let application: any = await getApplication(appId, targetJobUrl);
    if (!application && isSupabaseConfigured()) {
      const supabase = getDbClient();
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(appId);
      let query = supabase.from('gh_candidate_applications').select('*');
      if (isUuid) {
        query = query.eq('id', appId);
      } else {
        const candidateId = appId.includes('_') ? appId.split('_')[0] : appId;
        query = query.eq('applywizz_id', candidateId);
        if (targetJobUrl) query = query.eq('job_url', targetJobUrl);
      }
      const { data } = await query.order('created_at', { ascending: false }).limit(1).maybeSingle();
      application = data;
    }

    if (application) {
      if (application.status === 'APPLIED' || application.status === 'EMAIL_PROOF_PENDING') {
        res.status(400).json({ error: `Application has already been submitted (${application.status}).` });
        return;
      }
      const isAdmin = ['admin', 'dev'].includes((req as any).user?.role);
      if (
        !isAdmin &&
        (req as any).user?.email &&
        application.assigned_ca_email !== null &&
        application.assigned_ca_email !== undefined &&
        application.assigned_ca_email.trim().toLowerCase() !== String((req as any).user.email).trim().toLowerCase()
      ) {
        res.status(403).json({ error: 'Access denied' });
        return;
      }
    }

    const finalJobUrl = targetJobUrl || application?.job_url || application?.jobUrl;
    const finalApplywizz = application?.applywizz_id || application?.applywizzId || (appId.includes('_') ? appId.split('_')[0] : appId);
    const fieldsToSave = resolved_fields || application?.resolved_fields || application?.resolvedFields || [];
    let newStatus = (status || application?.status || 'READY_FOR_REVIEW') as ApplicationStatus;
    if (newStatus === 'APPLYING') {
      log.info(`[API] Submit endpoint received → setting status to: QUEUED (was: APPLYING)`);
      newStatus = 'QUEUED';
    }

    if (!finalJobUrl) {
      res.status(400).json({ error: 'Cannot approve application without job URL.' });
      return;
    }

    const operatorApprovedAt = new Date().toISOString();
    const saved = await upsertApplication({
      id: application?.id,
      applywizz_id: finalApplywizz,
      job_url: finalJobUrl,
      company_name: companyName || application?.company_name || application?.companyName || null,
      job_title: jobTitle || application?.job_title || application?.jobTitle || null,
      status: newStatus,
      resolved_fields: fieldsToSave,
      has_manual_edits: true,
      reviewed_at: new Date().toISOString(),
      operator_approved_at: operatorApprovedAt,
    });

    if (saved?.id) {
      await updateResolvedFields(saved.id, fieldsToSave, {
        has_manual_edits: true,
        reviewed_at: new Date().toISOString(),
        operator_approved_at: operatorApprovedAt,
        job_url: finalJobUrl,
        applywizz_id: finalApplywizz,
      });
    }

    res.json({
      success: true,
      application: saved,
    });
  } catch (err: unknown) {
    log.error(`[Applications Router] ❌ Failed to approve application ${appId}:`, err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * POST /api/applications/:id/retry
 * Requeues an operator-approved retryable failed application.
 */
applicationsRouter.post('/:id/retry', requireAuth, async (req: Request, res: Response): Promise<void> => {
  const rawAppId = req.params.id;
  const appId = Array.isArray(rawAppId) ? rawAppId[0] : String(rawAppId || '');
  const jobUrl = (req.body?.jobUrl as string) || (req.query?.jobUrl as string) || (req.query?.job_url as string);
  try {
    const application = await getApplication(appId, jobUrl);
    if (!application || application.status !== 'RETRY') {
      res.status(400).json({ error: 'This failure cannot be retried' });
      return;
    }

    const requeued = await retryFailedApplication(application);
    if (!requeued) {
      res.status(400).json({ error: 'This failure cannot be retried' });
      return;
    }

    log.info(`Operator triggered retry for ${appId}`);
    res.status(200).json({ success: true });
  } catch (err: unknown) {
    log.error(`[Applications Router] Failed to retry application ${appId}:`, err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * GET /api/applications/notifications
 * Retrieves recent succeeded (APPLIED) and failed (FAILED) applications with failure reasons.
 */
applicationsRouter.get('/notifications', async (_req: Request, res: Response): Promise<void> => {
  try {
    const notifications = await getRecentNotifications(40);
    res.json(notifications);
  } catch (err: unknown) {
    log.error('[Applications Router] Failed to get notifications:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * GET /api/applications
 * Returns applications filtered strictly by authenticated CA email and candidate they are viewing.
 */
applicationsRouter.get('/', async (req: Request, res: Response): Promise<void> => {
  const user = (req as any).user;
  const userEmail = getAuthenticatedCaEmail(req as any);
  const isAdmin = isUserAdmin(user || userEmail);

  const rawCandidate = req.query.applywizzId || req.query.applywizz_id || req.query.candidateId;
  const applywizzId = (typeof rawCandidate === 'string' ? rawCandidate : '').trim();

  const parsedRange = parseDashboardCreatedAtRange(req.query as Record<string, unknown>);
  if ('error' in parsedRange) {
    res.status(400).json({ error: parsedRange.error });
    return;
  }

  try {
    let allowedIds: Set<string> | null = null;
    let teamOperatorEmails: string[] | null = null;
    const authReq = req as AuthenticatedRequest;
    const viewAsManagerEmail = resolveViewAsOperatorManagerEmail(authReq);
    const role = resolveRequestAppRole(authReq, userEmail);
    const adminBypass = isAdmin && !viewAsManagerEmail;

    if (!adminBypass) {
      if (!userEmail && !viewAsManagerEmail) {
        log.error('[WorkHistory] ❌ CA email missing — cannot proceed');
        res.status(401).json({ error: 'Unauthorized: CA email missing — cannot proceed' });
        return;
      }

      if (viewAsManagerEmail) {
        const scope = await resolveManagerViewAsOperatorScope(viewAsManagerEmail, {
          startIso: parsedRange.startIso,
          endIso: parsedRange.endIso,
        });
        allowedIds = scope.allowedIds;
        teamOperatorEmails = scope.teamOperatorEmails;
        if (applywizzId && allowedIds && !allowedIds.has(applywizzId.toUpperCase())) {
          log.warn(
            `[API] GET /api/applications (manager=${viewAsManagerEmail}) → 403 (candidate ${applywizzId} not in manager team)`
          );
          res.status(403).json({
            error: `Access denied: Candidate '${applywizzId}' is not assigned to your account.`,
            applications: [],
          });
          return;
        }
      } else if (applywizzId && isSupabaseConfigured() && userEmail) {
        const supabase = getDbClient();
        const [{ data: prof }, { data: appRow }] = await Promise.all([
          supabase.from('gh_profiles').select('applywizz_id').eq('ca_email', userEmail).ilike('applywizz_id', applywizzId).limit(1),
          supabase.from('gh_candidate_applications').select('id').eq('assigned_ca_email', userEmail).ilike('applywizz_id', applywizzId).limit(1)
        ]);
        if ((!prof || prof.length === 0) && (!appRow || appRow.length === 0)) {
          log.warn(
            `[API] GET /api/applications (ca_email=${userEmail}) → 403 (candidate ${applywizzId} not assigned to CA in DB)`
          );
          res.status(403).json({
            error: `Access denied: Candidate '${applywizzId}' is not assigned to your account.`,
            applications: [],
          });
          return;
        }
      }
    }

    let applications: any[] = [];
    if (isSupabaseConfigured()) {
      const supabase = getDbClient();
      // Project scalar columns for summary list (excluding heavy JSONB payloads resolved_fields, user_inputs)
      // Filters APPLICATION_SUMMARY_COLUMNS to physical DB columns to prevent PostgREST column missing error
      const summaryColumns = APPLICATION_SUMMARY_COLUMNS.filter(
        (col) => !['location', 'match_score', 'failure_reason', 'last_error', 'proof_url'].includes(col)
      );
      const selectProjection = summaryColumns.join(',') || APPLICATION_SUMMARY_COLUMNS.join(',');
      let query = supabase.from('gh_candidate_applications').select(selectProjection).neq('status', 'FILTERED_OUT');

      if (applywizzId) {
        query = query.eq('applywizz_id', applywizzId);
      } else if (allowedIds) {
        query = query.in('applywizz_id', Array.from(allowedIds));
      }
      if (role === 'operator' && userEmail) {
        query = query.eq('assigned_ca_email', userEmail);
      }
      query = applyCreatedAtRangeFilter(query, {
        startIso: parsedRange.startIso,
        endIso: parsedRange.endIso,
      });
      const { data, error } = await query.order('created_at', { ascending: false });
      if (error) {
        log.error('[Applications Router] Failed to fetch applications from db:', error);
        res.status(500).json({ error: 'Internal server error' });
        return;
      }
      applications = filterOperatorApplicationJobs(
        ((data as any[]) || []).filter((app: any) => {
          if (app.resolved_fields !== undefined && !applicationRowHasPersistedResolution(app)) return false;
          if (!adminBypass && userEmail) {
            if (viewAsManagerEmail && teamOperatorEmails) {
              return applicationAssignedCaAllowed(
                app.assigned_ca_email,
                userEmail,
                'manager',
                teamOperatorEmails
              );
            }
            if (app.assigned_ca_email) {
              return app.assigned_ca_email.trim().toLowerCase() === userEmail.trim().toLowerCase();
            }
          }
          return true;
        })
      );
    }

    const logCandidate = applywizzId ? ` candidate=${applywizzId}` : '';
    log.info(
      `[API] GET /api/applications (ca_email=${userEmail || 'admin'}${logCandidate}) → filtered to ${applications.length} applications`
    );
    res.json({ applications });
  } catch (err: unknown) {
    log.error('[Applications Router] Failed to fetch applications:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * GET /api/applications/:id
 * Retrieves an application record with complete status, fields, and proof URLs.
 * Hydrates directly from Supabase first.
 */
applicationsRouter.get('/:id', async (req: Request, res: Response): Promise<void> => {
  const rawAppId = req.params.id;
  const appId = Array.isArray(rawAppId) ? rawAppId[0] : String(rawAppId || '');
  const jobUrl = (typeof req.query.job_url === 'string' ? req.query.job_url : '') ||
                 (typeof req.query.jobUrl === 'string' ? req.query.jobUrl : '');

  try {
    let app: any = null;

    if (isSupabaseConfigured()) {
      const supabase = getDbClient();
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(appId);
      let query = supabase.from('gh_candidate_applications').select('*');
      if (isUuid) {
        query = query.eq('id', appId);
      } else {
        const candidateId = appId.includes('_') ? appId.split('_')[0] : appId;
        query = query.eq('applywizz_id', candidateId);
        if (jobUrl) query = query.eq('job_url', jobUrl);
      }
      const { data } = await query
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      app = data;
    }

    if (!app) {
      app = await getApplication(appId, jobUrl);
    }

    if (!app) {
      res.status(404).json({ error: `Application '${appId}' not found.` });
      return;
    }

    const isAdmin = ['admin', 'dev'].includes((req as any).user?.role);
    if (
      !isAdmin &&
      (req as any).user &&
      app.assigned_ca_email !== null &&
      app.assigned_ca_email !== undefined &&
      app.assigned_ca_email.trim().toLowerCase() !== String((req as any).user.email).trim().toLowerCase()
    ) {
      res.status(403).json({ error: 'Access denied' });
      return;
    }

    if (!applicationRowHasPersistedResolution(app)) {
      res.status(404).json({ error: `Application '${appId}' is not yet resolved.` });
      return;
    }

    app = await hydrateAndPersistApplicationFields(app as ApplicationRow);

    const companyName = app.company_name || app.companyName || null;
    const jobTitle = app.job_title || app.jobTitle || null;
    const targetJobUrl = app.job_url || app.jobUrl || null;
    const targetApplywizzId = app.applywizz_id || app.applywizzId;

    res.json(
      serializeApplicationDto(app, {
        applywizz_id: targetApplywizzId,
        job_url: targetJobUrl,
        company_name: companyName,
        job_title: jobTitle,
      })
    );
  } catch (err: unknown) {
    log.error(`[Applications Router] ❌ Error fetching application ${appId}:`, err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

export default applicationsRouter;
