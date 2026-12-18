/**
 * @fileoverview Process Crash Guard and Stale Application Sweep (Phase 1).
 *
 * Protects the master Node.js daemon from terminating on Playwright CDP socket
 * disconnections, and sweeps orphaned in-flight applications on startup/shutdown.
 */

import { getDbClient } from '../db/client.js';
import {
  recoveryStatus,
  updateRecoveryStatus,
  type RecoveryApplicationRow,
  type RecoveryStatus,
} from '../db/applicationRecovery.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('CrashGuard');

const PLAYWRIGHT_CDP_PATTERNS = [
  /unexpected end of json input/i,
  /target closed/i,
  /browser closed/i,
  /protocol error/i,
  /cdp socket/i,
  /connection closed/i,
];

/**
 * Checks whether an error is an expected Playwright / CDP disconnect error.
 */
export function isPlaywrightCdpError(error: unknown): boolean {
  if (!error) return false;
  const message = error instanceof Error ? `${error.name} ${error.message} ${error.stack || ''}` : String(error);
  return PLAYWRIGHT_CDP_PATTERNS.some((pattern) => pattern.test(message));
}

/**
 * Handles uncaught exceptions. Suppresses CDP disconnect crashes to keep
 * daemon alive; exits on non-CDP fatal errors.
 */
export function handleUncaughtException(
  error: unknown,
  exitFn: (code: number) => void = (code) => process.exit(code)
): void {
  if (isPlaywrightCdpError(error)) {
    log.warn(`[CrashGuard] Suppressed Playwright CDP disconnect error: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  const errorMsg = error instanceof Error ? `${error.name}: ${error.message}\n${error.stack || ''}` : String(error);
  log.error(`[CrashGuard] [HALT] Uncaught exception: ${errorMsg}`);
  exitFn(1);
}

/**
 * Handles unhandled promise rejections.
 */
export function handleUnhandledRejection(
  reason: unknown,
  _promise: Promise<unknown>,
  _exitFn: (code: number) => void = (code) => process.exit(code)
): void {
  if (isPlaywrightCdpError(reason)) {
    log.warn(`[CrashGuard] Suppressed Playwright CDP unhandled rejection: ${reason instanceof Error ? reason.message : String(reason)}`);
    return;
  }
  const errorMsg = reason instanceof Error ? `${reason.name}: ${reason.message}` : String(reason);
  log.warn(`[CrashGuard] Unhandled promise rejection: ${errorMsg}`);
}

export interface StaleSweepDeps {
  fetchStale?: (cutoff: Date) => Promise<RecoveryApplicationRow[]>;
  /** Must only update the observed row if its status and recovery evidence still match. */
  updateStatus?: (row: RecoveryApplicationRow, newStatus: RecoveryStatus) => Promise<boolean>;
}

async function recoverStaleRows(
  rows: RecoveryApplicationRow[],
  update: (row: RecoveryApplicationRow, status: RecoveryStatus) => Promise<boolean>
): Promise<number> {
  let queued = 0;
  let proofPending = 0;
  let held = 0;
  let raced = 0;
  let errors = 0;
  for (const row of rows) {
    const status = recoveryStatus(row);
    if (!status) {
      held += 1;
      continue;
    }
    try {
      if (await update(row, status)) {
        if (status === 'QUEUED') queued += 1;
        else proofPending += 1;
      } else {
        raced += 1;
      }
    } catch (err) {
      errors += 1;
      const message = err instanceof Error ? err.message : String(err);
      log.warn(`[CrashGuard] Could not safely recover stale application ${row.id}: ${message}`);
    }
  }
  if (rows.length > 0) {
    log.info(
      `[CrashGuard] Stale recovery: queued=${queued}, proof_pending=${proofPending}, held=${held}, raced=${raced}, errors=${errors}.`
    );
  }
  return queued + proofPending;
}

/**
 * Sweeps stale OTP_REQUIRED/APPLYING rows. Persisted web proof resumes email proof;
 * submitted attempts without web proof are held to avoid duplicate submissions.
 */
export async function sweepStaleApplications(
  deps?: StaleSweepDeps,
  cutoffMs: number = 10 * 60 * 1000
): Promise<number> {
  const cutoff = new Date(Date.now() - cutoffMs);

  if (deps?.fetchStale && deps?.updateStatus) {
    const staleApps = await deps.fetchStale(cutoff);
    return recoverStaleRows(staleApps, deps.updateStatus);
  }

  try {
    const supabase = getDbClient();
    const { data, error } = await supabase
      .from('gh_candidate_applications')
      .select('id, status, updated_at, submitted_at, submission_intent_at, proof_web_url')
      .in('status', ['OTP_REQUIRED', 'APPLYING'])
      .lt('updated_at', cutoff.toISOString());

    if (error) {
      log.error(`[CrashGuard] Failed to fetch stale applications: ${error.message}`);
      return 0;
    }

    if (!data || data.length === 0) {
      return 0;
    }

    return await recoverStaleRows(data as RecoveryApplicationRow[], (row, status) =>
      updateRecoveryStatus(row, status, cutoff)
    );
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    log.error(`[CrashGuard] Stale application sweep error: ${msg}`);
    return 0;
  }
}

let isCrashGuardInstalled = false;

/**
 * Installs top-level process crash guards.
 */
export function setupProcessCrashGuard(): void {
  if (isCrashGuardInstalled) return;
  isCrashGuardInstalled = true;

  process.on('uncaughtException', (err) => handleUncaughtException(err));
  process.on('unhandledRejection', (reason, promise) => handleUnhandledRejection(reason, promise));

  log.info('[CrashGuard] Top-level crash guards installed.');
}
