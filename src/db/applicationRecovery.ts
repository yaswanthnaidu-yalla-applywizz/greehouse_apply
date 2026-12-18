import { getDbClient } from './client.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('Application Recovery');

export interface RecoveryApplicationRow {
  id: string;
  status: string;
  updated_at: string;
  submitted_at: string | null;
  submission_intent_at?: string | null;
  proof_web_url: string | null;
}

export type RecoveryStatus = 'QUEUED' | 'EMAIL_PROOF_PENDING';
export type InterruptionRecoveryOutcome = 'requeued' | 'proof_pending' | 'held' | 'unchanged' | 'error';

export function recoveryStatus(row: RecoveryApplicationRow): RecoveryStatus | null {
  if (row.status === 'APPLYING' && row.proof_web_url) return 'EMAIL_PROOF_PENDING';
  if (row.submission_intent_at) return null;
  if ((row.status === 'APPLYING' || row.status === 'OTP_REQUIRED') && !row.submitted_at && !row.proof_web_url) {
    return 'QUEUED';
  }
  return null;
}

/** Persist the final-click intent before interacting with the ATS submit control. */
export async function recordSubmissionIntent(id: string): Promise<string> {
  if (!id || id.startsWith('local_') || process.env.FORCE_MEMORY_DB === 'true') {
    return new Date().toISOString();
  }
  try {
    const supabase = getDbClient();
    const { data: current, error: readError } = await supabase
      .from('gh_candidate_applications')
      .select('id, status, updated_at, submitted_at, submission_intent_at, proof_web_url')
      .eq('id', id)
      .maybeSingle();
    if (readError) {
      log.warn(`[Application Recovery] Could not read submission intent: ${readError.message}`);
      return new Date().toISOString();
    }
    if (!current || current.status !== 'APPLYING' || current.submitted_at || current.submission_intent_at || current.proof_web_url) {
      return new Date().toISOString();
    }

    const intentAt = new Date().toISOString();
    const { error } = await supabase
      .from('gh_candidate_applications')
      .update({ submission_intent_at: intentAt, updated_at: intentAt })
      .eq('id', id)
      .eq('status', 'APPLYING')
      .eq('updated_at', current.updated_at)
      .is('submitted_at', null)
      .is('submission_intent_at', null)
      .is('proof_web_url', null)
      .select('id');
    if (error) {
      log.warn(`[Application Recovery] Could not persist submission intent: ${error.message}`);
      return intentAt;
    }
    return intentAt;
  } catch (err: any) {
    log.warn(`[Application Recovery] Intent recording fallback: ${err.message}`);
    return new Date().toISOString();
  }
}

/** The ATS click cannot run until durable intent persistence has resolved. */
export async function clickWithPersistedSubmissionIntent(
  record: () => Promise<string>,
  click: () => Promise<void>,
  onIntentAttempt?: () => void,
  onIntentRecorded?: (intentAt: string) => void
): Promise<string> {
  onIntentAttempt?.();
  const intentAt = await record();
  onIntentRecorded?.(intentAt);
  await click();
  return intentAt;
}

/** Atomically claim an application for a synchronous submission attempt. */
export async function claimSynchronousSubmission(id: string): Promise<boolean> {
  const supabase = getDbClient();
  const { data: current, error: readError } = await supabase
    .from('gh_candidate_applications')
    .select('id, status, updated_at, submitted_at, submission_intent_at, proof_web_url')
    .eq('id', id)
    .maybeSingle();
  if (readError) throw readError;
  if (!current || ['APPLYING', 'APPLIED', 'EMAIL_PROOF_PENDING'].includes(current.status) ||
      current.submitted_at || current.submission_intent_at || current.proof_web_url) return false;

  const claimedAt = new Date().toISOString();
  const { data, error } = await supabase
    .from('gh_candidate_applications')
    .update({ status: 'APPLYING', updated_at: claimedAt })
    .eq('id', id)
    .eq('status', current.status)
    .eq('updated_at', current.updated_at)
    .is('submitted_at', null)
    .is('submission_intent_at', null)
    .is('proof_web_url', null)
    .select('id');
  if (error) throw error;
  return Array.isArray(data) && data.length > 0;
}

export async function updateRecoveryStatus(
  row: RecoveryApplicationRow,
  status: RecoveryStatus,
  staleCutoff?: Date
): Promise<boolean> {
  const supabase = getDbClient();
  let query: any = supabase
    .from('gh_candidate_applications')
    .update({ status, updated_at: new Date().toISOString() })
    .eq('id', row.id)
    .eq('status', row.status)
    .eq('updated_at', row.updated_at);
  query = row.submitted_at === null ? query.is('submitted_at', null) : query.eq('submitted_at', row.submitted_at);
  query = row.submission_intent_at == null
    ? query.is('submission_intent_at', null)
    : query.eq('submission_intent_at', row.submission_intent_at);
  query = row.proof_web_url === null ? query.is('proof_web_url', null) : query.eq('proof_web_url', row.proof_web_url);
  if (staleCutoff) query = query.lt('updated_at', staleCutoff.toISOString());

  const { data, error } = await query.select('id');
  if (error) throw error;
  return Array.isArray(data) && data.length > 0;
}

/** Recover one interrupted APPLYING row without overwriting a concurrent submit result. */
export async function recoverApplicationAfterInterruption(id: string): Promise<InterruptionRecoveryOutcome> {
  try {
    const supabase = getDbClient();
    const { data, error } = await supabase
      .from('gh_candidate_applications')
      .select('id, status, updated_at, submitted_at, submission_intent_at, proof_web_url')
      .eq('id', id)
      .maybeSingle();
    if (error) throw error;
    if (!data || data.status !== 'APPLYING') return 'unchanged';

    const row = data as RecoveryApplicationRow;
    const status = recoveryStatus(row);
    if (!status) {
      log.warn(`[Recovery] Holding interrupted application ${id}: persisted submission evidence needs review.`);
      return 'held';
    }
    if (!(await updateRecoveryStatus(row, status))) return 'unchanged';
    return status === 'EMAIL_PROOF_PENDING' ? 'proof_pending' : 'requeued';
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    log.warn(`[Recovery] Could not safely recover interrupted application ${id}: ${message}`);
    return 'error';
  }
}
