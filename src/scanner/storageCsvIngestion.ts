/**
 * @fileoverview Automated Ingestion Service for CSV Dropzone in Supabase Storage.
 *
 * Workflow:
 * 1. Checks `csv_uploads` bucket in Supabase Storage for newly uploaded CSV files.
 * 2. Downloads the pending CSV to a temporary local file.
 * 3. Runs the master V1Pipeline with single worker concurrency for Railway survival.
 * 4. CSV applywizz IDs are the approval to fetch missing ApplyWizz profiles (then persist to `profiles`).
 * 5. Moves processed CSV into `csv_uploads/archive/` to prevent re-processing.
 * 6. Cleans up temporary files.
 *
 * Can be run programmatically via Express route `POST /api/admin/trigger-ingest-from-storage`
 * or via CLI: `npm run ingest:storage`.
 */

import fs from 'fs';
import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';
import { getDbClient, isSupabaseConfigured, resolveSupabaseCredentials, listSupabaseKeyCandidates, createSupabaseServerClient } from '../db/client.js';
import { getSupabaseKeyDiagnostics } from '../db/supabaseKeyDiagnostics.js';
import { CSV_UPLOADS_BUCKET } from '../db/storage.js';
import { isS3Configured, buildS3ObjectKey, listS3Objects, downloadFromS3, moveS3Object } from '../db/s3Storage.js';
import { V1Pipeline, PipelineResult } from '../orchestrator/pipeline.js';
import { config } from '../config/env.js';
import { createLogger, haltWithDevAlert } from '../utils/logger.js';
import { isPipelineCompactLogging } from '../utils/pipelineLogging.js';
import {
  isPipelineAbortedError,
  isPipelineStopEnabled,
  requestPipelineAbort,
  resetPipelineAbort,
} from '../orchestrator/pipelineAbort.js';
import crypto from 'crypto';
import { upsertIngestRun } from '../db/ingestRuns.js';
import { runStatsRollup } from '../db/statsRollup.js';
import { selectCsvIngestionTarget } from '../candidate/csvUploadValidation.js';
import { sendEmail } from '../services/azureEmail.js';
import { saveIngestFunnelStats } from '../db/funnelStats.js';
import * as fastCsv from 'fast-csv';
import { normalizeGreenhouseUrl } from './csvDeduplicator.js';
import {
  clearCurrentIngestFilterReport,
  writeCurrentIngestFilterReport,
} from './ingestFilterReport.js';

const log = createLogger('Storage Csv Ingestion');

export interface StorageIngestionResult {
  success: boolean;
  processedCount: number;
  processedFile?: string;
  archivePath?: string;
  pipelineResult?: PipelineResult;
  message: string;
  /** Set when an operator stopped the run via dev stop control */
  aborted?: boolean;
  notificationError?: string;
}

type DropzoneCsv = { name: string; createdAt: string | null };

function isPendingCsvObjectName(name: string): boolean {
  const n = (name || '').replace(/^\/+/, '').trim();
  if (!n || n.startsWith('.')) return false;
  const lower = n.toLowerCase();
  if (!lower.endsWith('.csv')) return false;
  if (lower === 'archive' || lower.startsWith('archive/')) return false;
  return true;
}

/**
 * Probe every configured key with a fresh client. Anon/publishable JWTs return [] with no error.
 */
export async function listPendingDropzoneCsvs(): Promise<{
  files: DropzoneCsv[];
  source: string;
  listedNames: string[];
  probeLines: string[];
}> {
  if (isS3Configured()) {
    const prefix = buildS3ObjectKey('gh_csv_uploads', '');
    const listed = await listS3Objects(prefix, 200);
    const listedNames = listed.map((f) => f.name).filter(Boolean);
    const fromList = listed
      .filter((f) => isPendingCsvObjectName(f.name || ''))
      .map((f) => ({ name: f.name, createdAt: f.lastModified ? f.lastModified.toISOString() : null }));
    fromList.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    return { files: fromList, source: 's3.listObjectsV2', listedNames, probeLines: ['s3: prefix=' + prefix + ' entries=' + listedNames.length] };
  }
  const { url, candidates } = listSupabaseKeyCandidates();
  const probeLines: string[] = [];

  if (candidates.length === 0) {
    probeLines.push('no SUPABASE_SERVICE_KEY or SUPABASE_SERVICE_ROLE_KEY on this process');
    return { files: [], source: 'storage.list', listedNames: [], probeLines };
  }

  for (const candidate of candidates) {
    const diag = getSupabaseKeyDiagnostics(url, candidate.key);
    const client = createSupabaseServerClient(url, candidate.key);
    const { data: listed, error: listError } = await client.storage
      .from(CSV_UPLOADS_BUCKET)
      .list('', { limit: 100, offset: 0 });
    const listNames = (listed || []).map((f) => f.name).filter(Boolean);
    const line = `${candidate.source}: jwt.role=${diag.jwtRole ?? 'unknown'} keyShape=${diag.keyShape} urlRefMatch=${diag.urlRefMatch} entries=${listNames.length} names=${listNames.join(',') || '(none)'}${listError ? ` error=${listError.message}` : ''}`;
    probeLines.push(line);
    if (!isPipelineCompactLogging()) {
      log.info(`[Storage CSV Ingestion] Probe ${line}`);
    }

    const fromList = (listed || [])
      .filter((f) => isPendingCsvObjectName(f.name || ''))
      .map((f) => ({ name: f.name, createdAt: f.created_at ?? null }));
    if (fromList.length > 0) {
      fromList.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
      return { files: fromList, source: candidate.source, listedNames: listNames, probeLines };
    }
  }

  return {
    files: [],
    source: 'storage.list',
    listedNames: [],
    probeLines,
  };
}

/**
 * Checks the `csv_uploads` storage bucket, ingests the latest CSV file, and moves it to `archive/`.
 */
export function computeIngestFunnelStats(
  csvRows: Array<{ task_id?: string; applywizz_id?: string; job_url?: string; company_name?: string }>,
  createdTaskIds: Set<string>,
  profiles: Map<string, { zoho_connected?: boolean }>,
  templates: Map<string, { is_expired?: boolean }>,
  exclusionContext?: {
    clearanceUrls?: Set<string>;
    excludedCompanyPairs?: Set<string>;
    latestEmployerPairs?: Set<string>;
    alreadyAppliedPairs?: Set<string>;
  }
) {
  const dropReasons = {
    zoho_disconnected: 0,
    job_expired: 0,
    no_scan_template: 0,
    security_clearance: 0,
    excluded_company: 0,
    latest_employer: 0,
    already_applied: 0,
    exclusions_or_other: 0,
  };

  const droppedDetails: Array<{
    applywizzId: string;
    companyName: string;
    jobUrl: string;
    reason: string;
  }> = [];

  for (const r of csvRows) {
    const taskId = r.task_id || '';
    if (taskId && createdTaskIds.has(taskId)) {
      continue;
    }
    const cid = (r.applywizz_id || '').toUpperCase();
    const rawUrl = r.job_url || '';
    const normUrl = normalizeGreenhouseUrl(rawUrl);
    const profile = profiles.get(cid);
    const template = templates.get(normUrl) || templates.get(rawUrl);

    let reasonKey: keyof typeof dropReasons = 'exclusions_or_other';
    let reasonText = 'Excluded or filtered at resolution';

    const pairNorm = `${cid}|${normUrl}`;
    const pairRaw = `${cid}|${rawUrl}`;

    if (profile && profile.zoho_connected === false) {
      reasonKey = 'zoho_disconnected';
      reasonText = 'Candidate Zoho mailbox not connected';
    } else if (template && template.is_expired) {
      reasonKey = 'job_expired';
      reasonText = 'Job posting closed or expired';
    } else if (!template) {
      reasonKey = 'no_scan_template';
      reasonText = 'Job template not found / scanning failed';
    } else if (exclusionContext?.clearanceUrls && (exclusionContext.clearanceUrls.has(normUrl) || exclusionContext.clearanceUrls.has(rawUrl))) {
      reasonKey = 'security_clearance';
      reasonText = 'Security clearance question required';
    } else if (exclusionContext?.excludedCompanyPairs && (exclusionContext.excludedCompanyPairs.has(pairNorm) || exclusionContext.excludedCompanyPairs.has(pairRaw))) {
      reasonKey = 'excluded_company';
      reasonText = 'Excluded company policy';
    } else if (exclusionContext?.latestEmployerPairs && (exclusionContext.latestEmployerPairs.has(pairNorm) || exclusionContext.latestEmployerPairs.has(pairRaw))) {
      reasonKey = 'latest_employer';
      reasonText = 'Previous or current employer conflict';
    } else if (exclusionContext?.alreadyAppliedPairs && (exclusionContext.alreadyAppliedPairs.has(pairNorm) || exclusionContext.alreadyAppliedPairs.has(pairRaw))) {
      reasonKey = 'already_applied';
      reasonText = 'Already applied / duplicate';
    }

    dropReasons[reasonKey]++;
    droppedDetails.push({
      applywizzId: cid,
      companyName: r.company_name || 'Unknown',
      jobUrl: rawUrl,
      reason: reasonText,
    });
  }

  return {
    totalCsvRows: csvRows.length,
    tasksCreated: createdTaskIds.size,
    droppedRows: csvRows.length - createdTaskIds.size,
    dropReasons,
    droppedDetails,
  };
}

export async function recordIngestFunnel(tempFilePath: string, runId: string): Promise<void> {
  try {
    const rows: any[] = [];
    await new Promise<void>((resolve, reject) => {
      fs.createReadStream(tempFilePath)
        .pipe(fastCsv.parse({ headers: true, trim: true }))
        .on('error', reject)
        .on('data', (r) => rows.push(r))
        .on('end', () => resolve());
    });

    const supabase = getDbClient();
    const { data: recentApps } = await supabase
      .from('gh_candidate_applications')
      .select('task_id')
      .gte('created_at', new Date(Date.now() - 3 * 3600 * 1000).toISOString());

    const createdTaskIds = new Set((recentApps || []).map((a) => a.task_id).filter(Boolean));
    const uniqueCandidateIds = Array.from(new Set(rows.map((r) => (r.applywizz_id || '').trim().toUpperCase())));
    const profilesMap = new Map();
    for (let i = 0; i < uniqueCandidateIds.length; i += 50) {
      const chunk = uniqueCandidateIds.slice(i, i + 50);
      const { data } = await supabase.from('gh_profiles').select('applywizz_id, zoho_connected').in('applywizz_id', chunk);
      for (const p of data || []) {
        profilesMap.set(p.applywizz_id.toUpperCase(), p);
      }
    }

    const uniqueUrls = Array.from(new Set(rows.map((r) => normalizeGreenhouseUrl(r.job_url || ''))));
    const templatesMap = new Map();
    for (let i = 0; i < uniqueUrls.length; i += 50) {
      const chunk = uniqueUrls.slice(i, i + 50);
      const { data } = await supabase.from('gh_scanned_job_templates').select('job_url, is_expired').in('job_url', chunk);
      for (const t of data || []) {
        templatesMap.set(t.job_url, t);
      }
    }

    const stats = computeIngestFunnelStats(rows, createdTaskIds, profilesMap, templatesMap);
    const todayIST = new Date().toISOString().slice(0, 10);
    await saveIngestFunnelStats(todayIST, { ...stats, runId });
    log.info(`[Storage CSV Ingestion] Recorded funnel stats: ${stats.tasksCreated}/${stats.totalCsvRows} created`);
  } catch (err: any) {
    log.warn(`[Storage CSV Ingestion] Could not record funnel stats: ${err.message}`);
  }
}

export async function ingestCsvFromStorage(options?: {
  runId?: string;
  triggeredBy?: string;
  limit?: number;
  fileName?: string;
}): Promise<StorageIngestionResult> {
  await clearCurrentIngestFilterReport();
  const runId = options?.runId || crypto.randomUUID();
  const triggeredBy = options?.triggeredBy;

  if (!isSupabaseConfigured()) {
    haltWithDevAlert(
      'Supabase',
      'Supabase connection failure — bad credentials, unreachable, or empty key probe'
    );
  }

  const { url: supabaseUrl, serviceKey: rawServiceKey, serviceKeySource } = resolveSupabaseCredentials();
  const keyDiag = getSupabaseKeyDiagnostics(supabaseUrl, rawServiceKey);
  const compact = isPipelineCompactLogging();
  if (!compact) {
    log.info(
      `[Storage CSV Ingestion] Credential identity (${serviceKeySource ?? 'unknown'}): ${keyDiag.summary}`
    );
  }
  if (keyDiag.keyHadSurroundingWhitespace) {
    log.warn(
      '[Storage CSV Ingestion] SUPABASE_SERVICE_KEY has leading/trailing whitespace — trim the value in Railway.'
    );
  }

  if (!compact) {
    log.info(`[Storage CSV Ingestion] 🔍 Checking bucket '${CSV_UPLOADS_BUCKET}' for pending CSV files...`);
  }

  let pendingCsvFiles: DropzoneCsv[];
  let source = 'storage.list';
  let probeLines: string[] = [];
  if (options?.fileName !== undefined) {
    pendingCsvFiles = [];
    source = 'explicit upload target';
  } else {
    const pending = await listPendingDropzoneCsvs();
    pendingCsvFiles = pending.files;
    source = pending.source;
    probeLines = pending.probeLines;
  }

  const targetFile = selectCsvIngestionTarget(options?.fileName, pendingCsvFiles);
  if (!targetFile) {
    const probe = probeLines.join(' | ') || '(no keys probed)';
    const hint = ` Source=${source}. ${probe}`;
    const { candidates } = listSupabaseKeyCandidates();
    const looksLikeEmptyKeyProbe =
      candidates.length === 0 ||
      probeLines.every((line) => !/jwt\.role=service_role/.test(line));
    if (looksLikeEmptyKeyProbe) {
      haltWithDevAlert(
        'Supabase',
        'Supabase connection failure — bad credentials, unreachable, or empty key probe'
      );
    }
    log.info(`[Storage CSV Ingestion] ℹ️ No pending CSV files found in dropzone.${hint}`);
    void upsertIngestRun({
      id: runId,
      status: 'completed',
      finished_at: new Date().toISOString(),
      processed_count: 0,
      phase: 'Completed',
      message: `No pending CSV files in csv_uploads storage dropzone.${hint}`,
      triggered_by: triggeredBy,
    });
    return {
      success: false,
      processedCount: 0,
      message: `No pending CSV files in csv_uploads storage dropzone.${hint}`,
    };
  }

  const supabase = getDbClient();
  log.info(
    `[Storage CSV Ingestion] ingest file="${targetFile.name}" source=${source} bucket=${CSV_UPLOADS_BUCKET}`
  );

  void upsertIngestRun({
    id: runId,
    status: 'running',
    processed_file: targetFile.name,
    phase: 'Phase A',
    message: `Starting ingestion for ${targetFile.name}`,
    triggered_by: triggeredBy,
  });

  // Download from Supabase Storage
  let fileData: any = null;
  let downloadError: any = null;
  if (isS3Configured()) {
    const buf = await downloadFromS3(buildS3ObjectKey('gh_csv_uploads', targetFile.name));
    if (buf) {
      fileData = { arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) };
    } else {
      downloadError = { message: 'S3 download returned null' };
    }
  } else {
    const dlRes = await supabase.storage.from(CSV_UPLOADS_BUCKET).download(targetFile.name);
    fileData = dlRes.data;
    downloadError = dlRes.error;
  }

  if (downloadError || !fileData) {
    log.error(`[Storage CSV Ingestion] ❌ Download failed:`, downloadError?.message);
    const errMessage = `Failed to download ${targetFile.name}: ${downloadError?.message}`;
    void upsertIngestRun({
      id: runId,
      status: 'failed',
      finished_at: new Date().toISOString(),
      processed_file: targetFile.name,
      phase: 'Failed',
      error: errMessage,
      message: errMessage,
      triggered_by: triggeredBy,
    });
    throw new Error(errMessage);
  }

  const arrayBuffer = await fileData.arrayBuffer();
  const buffer = Buffer.from(arrayBuffer);

  // Write to temporary local file
  const sanitizedName = path.basename(targetFile.name).replace(/[^a-zA-Z0-9._-]/g, '_');
  const tempFilePath = path.join(os.tmpdir(), `csv_dropzone_${Date.now()}_${sanitizedName}`);
  fs.writeFileSync(tempFilePath, buffer);
  if (!compact) {
    log.info(`[Storage CSV Ingestion] 💾 Saved temp CSV to: ${tempFilePath} (${(buffer.length / 1024).toFixed(1)} KB)`);
  }

  let pipelineResult: PipelineResult | undefined;
  let currentPhase = 'Phase A';
  const originalConsoleLog = console.log;

  try {
    resetPipelineAbort();
    
    // Stats Rollup Execution
    await runStatsRollup();

    // Ingestion-time CA candidate mapping sync
    try {
      const { syncCaCandidateAssignments } = await import('../services/caAssignmentSync.js');
      await syncCaCandidateAssignments();
    } catch (caSyncErr) {
      log.warn('[Storage CSV Ingestion] CA assignment sync non-blocking warning:', caSyncErr);
    }
    log.info('[Pipeline] stats rollup complete');

    // Run V1Pipeline with single worker concurrency for Railway stability
    const pipeline = new V1Pipeline();
    log.info(`[Storage CSV Ingestion] pipeline start file="${targetFile.name}" workers=${config.WORKER_POOL_SIZE || 1}`);

    console.log = (...args: unknown[]) => {
      try {
        const text = args.map((a) => (typeof a === 'string' ? a : '')).join(' ');
        const match = text.match(/(?:\[Pipeline Phase |\[Pipeline\] phase )([A-D](?:\.5)?)/i);
        if (match) {
          const phaseLetter = match[1].toUpperCase();
          const phaseName = `Phase ${phaseLetter}`;
          if (phaseName !== currentPhase) {
            currentPhase = phaseName;
            void upsertIngestRun({
              id: runId,
              status: 'running',
              processed_file: targetFile.name,
              phase: phaseName,
              message: `Executing ${phaseName}`,
              triggered_by: triggeredBy,
            });
          }
        }
      } catch {
        // Safe fallback if formatting fails
      }
      return originalConsoleLog.apply(console, args);
    };

    try {
      pipelineResult = await pipeline.runFullPipeline(tempFilePath, config.OUTPUT_DIR, {
        concurrency: config.WORKER_POOL_SIZE || 1,
        limit: options?.limit,
      });
    } catch (pipelineErr) {
      if (isPipelineAbortedError(pipelineErr)) {
        log.warn(`[Storage CSV Ingestion] ⏹️ ${pipelineErr.message}`);
        void upsertIngestRun({
          id: runId,
          status: 'aborted',
          finished_at: new Date().toISOString(),
          processed_count: 0,
          processed_file: targetFile.name,
          phase: 'Aborted',
          message: pipelineErr.message,
          triggered_by: triggeredBy,
        });
        return {
          success: false,
          processedCount: 0,
          processedFile: targetFile.name,
          message: pipelineErr.message,
          aborted: true,
        };
      }
      const errMessage = (pipelineErr as any)?.message || String(pipelineErr);
      void upsertIngestRun({
        id: runId,
        status: 'failed',
        finished_at: new Date().toISOString(),
        processed_count: 0,
        processed_file: targetFile.name,
        phase: 'Failed',
        error: errMessage,
        message: errMessage,
        triggered_by: triggeredBy,
      });
      throw pipelineErr;
    }

    const pr = pipelineResult;
    await recordIngestFunnel(tempFilePath, runId);
    log.info(
      `[Storage CSV Ingestion] pipeline complete file="${targetFile.name}" candidates=${pr?.uniqueCandidates ?? '?'} urls=${pr?.uniqueUrls ?? '?'} applications=${pr?.resolvedApplications ?? '?'} duration_ms=${pr?.durationMs ?? '?'} status=${pr?.status ?? '?'}`
    );

    // Move processed CSV to archive folder in Supabase Storage
    const archiveDest = `archive/${Date.now()}_${sanitizedName}`;
    let moveError: any = null;
    if (isS3Configured()) {
      const moved = await moveS3Object(buildS3ObjectKey('gh_csv_uploads', targetFile.name), buildS3ObjectKey('gh_csv_uploads', archiveDest));
      if (!moved) moveError = { message: 'S3 move failed' };
    } else {
      const mvRes = await supabase.storage.from(CSV_UPLOADS_BUCKET).move(targetFile.name, archiveDest);
      moveError = mvRes.error;
    }

    if (moveError) {
      log.warn(`[Storage CSV Ingestion] ⚠️ Warning: Could not move file to ${archiveDest}: ${moveError.message}`);
    } else {
      if (!compact) log.info(`[Storage CSV Ingestion] 📦 Archived storage file to: ${archiveDest}`);
    }

    let notificationError: string | undefined;
    if (pipelineResult && ['SUCCESS', 'PARTIAL'].includes(pipelineResult.status)) {
      try {
        const reportPath = await writeCurrentIngestFilterReport(pipelineResult.ingestFilterReport);
        const content = await fs.promises.readFile(reportPath);
        const emailResult = await sendEmail({
          to: 'yaswanthnaiduyalla@applywizz.ai',
          subject: `ApplyWizz ingestion filter report - ${new Date().toISOString()}`,
          text: 'The CSV report of applications filtered during ingestion is attached.',
          attachments: [{
            name: 'ingest-filter-report.csv',
            contentType: 'text/csv',
            contentBytes: content.toString('base64'),
          }],
        });
        if (!emailResult.success) {
          throw new Error(emailResult.error || 'Report email could not be sent.');
        }
      } catch (error) {
        notificationError = error instanceof Error ? error.message : String(error);
        log.error(`[Storage CSV Ingestion] Filter report notification failed: ${notificationError}`);
      }
    }

    void upsertIngestRun({
      id: runId,
      status: 'completed',
      finished_at: new Date().toISOString(),
      processed_count: 1,
      processed_file: targetFile.name,
      phase: 'Completed',
      message: `Successfully processed and archived ${targetFile.name}.`,
      triggered_by: triggeredBy,
    });

    return {
      success: true,
      processedCount: 1,
      processedFile: targetFile.name,
      archivePath: archiveDest,
      pipelineResult,
      message: `Successfully processed and archived ${targetFile.name}.`,
      ...(notificationError ? { notificationError } : {}),
    };
  } finally {
    console.log = originalConsoleLog;
    // Clean up temporary local file
    try {
      if (fs.existsSync(tempFilePath)) {
        fs.unlinkSync(tempFilePath);
        if (!compact) log.info(`[Storage CSV Ingestion] 🧹 Cleaned up temp file: ${tempFilePath}`);
      }
    } catch (cleanupErr: any) {
      log.warn(`[Storage CSV Ingestion] ⚠️ Could not remove temp file: ${cleanupErr.message}`);
    }
  }
}

// Direct CLI execution check
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);

if (isMain) {
  log.info('--- Starting Storage CSV Ingestion CLI ---');
  if (isPipelineStopEnabled()) {
    process.on('SIGINT', () => {
      log.warn('[Storage CSV Ingestion] ⏹️ SIGINT — requesting pipeline stop…');
      requestPipelineAbort();
    });
  }
  ingestCsvFromStorage()
    .then((result) => {
      log.info('Result:', JSON.stringify(result, null, 2));
      process.exit(result.success ? 0 : 1);
    })
    .catch((err) => {
      haltWithDevAlert('CSV', 'CSV parse failure — malformed CSV or zero valid rows parsed', err);
    });
}
