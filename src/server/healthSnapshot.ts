/**
 * High-level health probes shared by Admin (traffic lights) and Dev (same probes, more detail).
 */

import { countApplicationsByStatus, listApplications } from '../db/applications.js';
import { isSupabaseConfigured, getDbClient } from '../db/client.js';
import { CSV_UPLOADS_BUCKET } from '../db/storage.js';
import { isS3Configured, headS3Bucket } from '../db/s3Storage.js';
import { config } from '../config/env.js';
import { isAzureEmailConfigured } from '../services/azureEmail.js';
import { getIngestRun, getQueueDaemon } from './runtimeState.js';

export type ProbeStatus = 'ok' | 'error' | 'not_configured' | 'degraded';

export interface ServiceProbe {
  name: string;
  status: ProbeStatus;
  detail: string;
  responseMs?: number;
  lastError?: string;
}

export interface HealthSnapshot {
  generatedAt: string;
  probes: ServiceProbe[];
  queue: {
    queued: number;
    applying: number;
    failed: number;
    applied: number;
    otpRequired: number;
    emailProofPending: number;
    stuck: number;
  };
  workers: ReturnType<NonNullable<ReturnType<typeof getQueueDaemon>>['getSnapshot']> | {
    running: boolean;
    workerCount: number;
    idleCount: number;
    pendingAssignments: number;
    inFlightCount: number;
    inFlightIds: string[];
    laneLengths: number[];
    enabled: boolean;
    replicaCount?: number;
  };
  ingest: ReturnType<typeof getIngestRun>;
}

let cachedSnapshot: HealthSnapshot | null = null;
let lastCheckTime = 0;
const CACHE_TTL_MS = 10000; // 10 seconds

export function clearHealthSnapshotCache(): void {
  cachedSnapshot = null;
  lastCheckTime = 0;
}

async function pingUrl(url: string, timeoutMs = 5000): Promise<{ ok: boolean; status?: number; responseMs: number; error?: string }> {
  const started = Date.now();
  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json', 'User-Agent': 'ApplyWizz-Greenhouse-Automation/1.0' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { ok: response.ok, status: response.status, responseMs: Date.now() - started };
  } catch (err: any) {
    return { ok: false, responseMs: Date.now() - started, error: err?.message || 'request failed' };
  }
}

/** ApplyWizz get-client-details without an id returns 400. That still means the host answered. */
function applywizzProbeStatus(ping: { status?: number; error?: string }): {
  status: ProbeStatus;
  detail: string;
} {
  const code = ping.status;
  if (typeof code === 'number' && code < 500) {
    if (code === 400) {
      return { status: 'ok', detail: 'HTTP 400 (reachable; get-client-details needs applywizz_id)' };
    }
    return { status: 'ok', detail: `HTTP ${code}` };
  }
  return { status: 'error', detail: ping.error || (code ? `HTTP ${code}` : 'request failed') };
}

async function probeDb(): Promise<ServiceProbe> {
  if (!isSupabaseConfigured()) {
    return { name: 'database', status: 'not_configured', detail: 'SUPABASE_URL / service key missing.' };
  }
  const dbStarted = Date.now();
  try {
    const { error } = await getDbClient().from('gh_profiles').select('id').limit(1);
    return {
      name: 'database',
      status: error ? 'error' : 'ok',
      detail: error ? error.message : 'profiles reachable',
      responseMs: Date.now() - dbStarted,
      lastError: error?.message,
    };
  } catch (err: any) {
    return {
      name: 'database',
      status: 'error',
      detail: err?.message || 'database probe failed',
      responseMs: Date.now() - dbStarted,
      lastError: err?.message,
    };
  }
}

async function probeStorage(): Promise<ServiceProbe> {
  if (isS3Configured()) {
    const storageStarted = Date.now();
    const ok = await headS3Bucket();
    return {
      name: 'storage',
      status: ok ? 'ok' : 'error',
      detail: ok ? `S3 bucket ${config.AWS_S3_BUCKET} reachable` : `S3 bucket ${config.AWS_S3_BUCKET} unreachable`,
      responseMs: Date.now() - storageStarted,
      lastError: ok ? undefined : 'S3 HeadBucket failed',
    };
  }

  if (!isSupabaseConfigured()) {
    return { name: 'storage', status: 'not_configured', detail: 'Supabase Storage not configured.' };
  }
  const storageStarted = Date.now();
  try {
    const { error } = await getDbClient().storage.from(CSV_UPLOADS_BUCKET).list('', { limit: 1 });
    return {
      name: 'storage',
      status: error ? 'error' : 'ok',
      detail: error ? error.message : `${CSV_UPLOADS_BUCKET} list ok`,
      responseMs: Date.now() - storageStarted,
      lastError: error?.message,
    };
  } catch (err: any) {
    return {
      name: 'storage',
      status: 'error',
      detail: err?.message || 'storage probe failed',
      responseMs: Date.now() - storageStarted,
      lastError: err?.message,
    };
  }
}

async function probeZoho(): Promise<ServiceProbe> {
  const zohoUrl = (config.ZOHO_CONNECTOR_URL || '').trim();
  if (!zohoUrl) {
    return { name: 'zoho', status: 'not_configured', detail: 'ZOHO_CONNECTOR_URL missing' };
  }
  const zoho = await pingUrl(zohoUrl);
  return {
    name: 'zoho',
    status: zoho.ok ? 'ok' : 'error',
    detail: zoho.ok ? `HTTP ${zoho.status}` : zoho.error || `HTTP ${zoho.status}`,
    responseMs: zoho.responseMs,
    lastError: zoho.error,
  };
}

async function probeApplywizz(): Promise<ServiceProbe> {
  try {
    const applywizzUrl = new URL(config.APPLYWIZZ_API_URL);
    applywizzUrl.search = '';
    const applywizz = await pingUrl(applywizzUrl.toString());
    const judged = applywizzProbeStatus(applywizz);
    return {
      name: 'applywizz',
      status: judged.status,
      detail: judged.detail,
      responseMs: applywizz.responseMs,
      lastError: judged.status === 'error' ? applywizz.error : undefined,
    };
  } catch (err: any) {
    return {
      name: 'applywizz',
      status: 'error',
      detail: err?.message || 'APPLYWIZZ_API_URL invalid',
      lastError: err?.message,
    };
  }
}

export async function collectHealthSnapshot(): Promise<HealthSnapshot> {
  if (cachedSnapshot && Date.now() - lastCheckTime < CACHE_TTL_MS) {
    return cachedSnapshot;
  }

  const [dbRes, storageRes, zohoRes, applywizzRes] = await Promise.allSettled([
    probeDb(),
    probeStorage(),
    probeZoho(),
    probeApplywizz(),
  ]);

  const extractProbe = (res: PromiseSettledResult<ServiceProbe>, fallbackName: string): ServiceProbe => {
    if (res.status === 'fulfilled') {
      return res.value;
    }
    return {
      name: fallbackName,
      status: 'error',
      detail: res.reason?.message || `${fallbackName} probe failed`,
      lastError: res.reason?.message,
    };
  };

  const probes: ServiceProbe[] = [
    extractProbe(dbRes, 'database'),
    extractProbe(storageRes, 'storage'),
    {
      name: 'email_otp',
      status: isAzureEmailConfigured() ? 'ok' : 'not_configured',
      detail: isAzureEmailConfigured() ? 'Azure / M365 sender configured' : 'Azure email env vars missing',
    },
    extractProbe(zohoRes, 'zoho'),
    extractProbe(applywizzRes, 'applywizz'),
  ];

  const [queued, applying, failed, applied, otpRequired, emailProofPending] = await Promise.all([
    countApplicationsByStatus('QUEUED'),
    countApplicationsByStatus('APPLYING'),
    countApplicationsByStatus('FAILED'),
    countApplicationsByStatus('APPLIED'),
    countApplicationsByStatus('OTP_REQUIRED'),
    countApplicationsByStatus('EMAIL_PROOF_PENDING'),
  ]);

  const applyingRows = await listApplications({ status: 'APPLYING' });
  const stuckCutoff = Date.now() - 15 * 60 * 1000;
  const stuck = applyingRows.filter((row) => {
    const at = Date.parse(row.updated_at || row.created_at || '');
    return Number.isFinite(at) && at < stuckCutoff;
  }).length;

  let activeHeartbeats: any[] = [];
  if (isSupabaseConfigured()) {
    try {
      const cutoff = new Date(Date.now() - 30000).toISOString();
      const { data } = await getDbClient()
        .from('gh_system_worker_heartbeats')
        .select('*')
        .or('service_name.eq.submitter_pool,service_name.like.submitter_pool:%')
        .gt('updated_at', cutoff);
      if (data && data.length > 0) {
        activeHeartbeats = data;
      }
    } catch {
      // Fall through to in-process snapshot
    }
  }

  const daemon = getQueueDaemon();
  const localSnapshot = daemon ? daemon.getSnapshot() : null;

  const isRunning = activeHeartbeats.length > 0
    ? activeHeartbeats.some((hb) => hb.status === 'running')
    : (localSnapshot?.running ?? false);
  const workerCount = activeHeartbeats.length > 0
    ? activeHeartbeats.reduce((sum, hb) => sum + (hb.worker_count || 0), 0)
    : (localSnapshot?.workerCount ?? 0);
  const idleCount = activeHeartbeats.length > 0
    ? activeHeartbeats.reduce((sum, hb) => sum + (hb.idle_count || 0), 0)
    : (localSnapshot?.idleCount ?? 0);
  const inFlightCount = activeHeartbeats.length > 0
    ? activeHeartbeats.reduce((sum, hb) => sum + (hb.in_flight_count || 0), 0)
    : (localSnapshot?.inFlightCount ?? 0);
  const inFlightIds = activeHeartbeats.length > 0
    ? activeHeartbeats.flatMap((hb) => (Array.isArray(hb.in_flight_ids) ? hb.in_flight_ids : []))
    : (localSnapshot?.inFlightIds ?? []);
  const laneLengths = activeHeartbeats.length > 0
    ? activeHeartbeats.flatMap((hb) => (Array.isArray(hb.lane_lengths) ? hb.lane_lengths : []))
    : (localSnapshot?.laneLengths ?? []);
  const isEnabled = Boolean(activeHeartbeats.length > 0 || process.env.ENABLE_QUEUE_WORKER === 'true');

  const workers = {
    running: isRunning,
    workerCount,
    idleCount,
    pendingAssignments: localSnapshot?.pendingAssignments ?? 0,
    inFlightCount,
    inFlightIds,
    laneLengths,
    enabled: isEnabled,
    replicaCount: activeHeartbeats.length,
  };

  probes.push({
    name: 'queue',
    status: workers.enabled ? (queued > 50 ? 'degraded' : 'ok') : 'not_configured',
    detail: workers.enabled ? `${queued} queued, ${applying} applying` : 'Queue worker not active',
  });
  probes.push({
    name: 'workers',
    status: workers.running ? 'ok' : workers.enabled ? 'error' : 'not_configured',
    detail: workers.running
      ? `${workers.inFlightCount} in flight, ${workers.idleCount} idle`
      : workers.enabled
        ? 'worker registered but not running'
        : 'queue worker disabled',
  });
  probes.push({
    name: 'api',
    status: 'ok',
    detail: 'process up',
  });

  const snapshot: HealthSnapshot = {
    generatedAt: new Date().toISOString(),
    probes,
    queue: { queued, applying, failed, applied, otpRequired, emailProofPending, stuck },
    workers,
    ingest: getIngestRun(),
  };

  cachedSnapshot = snapshot;
  lastCheckTime = Date.now();
  return snapshot;
}

export const getSystemHealthSnapshot = collectHealthSnapshot;

export function trafficLights(probes: ServiceProbe[]): Record<string, ProbeStatus> {
  return Object.fromEntries(probes.map((probe) => [probe.name, probe.status]));
}
