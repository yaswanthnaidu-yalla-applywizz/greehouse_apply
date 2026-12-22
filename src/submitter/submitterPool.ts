/**
 * Fixed three-worker submission pool.
 *
 * Queue acquisition remains centralized so applications are assigned in the
 * order returned by the queue daemon. Each worker processes its own lane
 * serially while the three lanes run concurrently.
 */

import {
  getNextQueuedApplicationForRoundRobin,
  logQueueStatusChange,
  recoverStaleApplyingApplications,
  requeueApplicationForRetry,
  updateStatus,
  type ApplicationRow,
} from '../db/applications.js';
import { wsManager } from '../server/ws.js';
import { runLiveSubmit, type LiveSubmitOptions, type LiveSubmitResult } from './liveSubmit.js';
import { submitAshbyApplication } from './ashbySubmit.js';
import { submitLeverApplication } from './leverSubmit.js';
import { createLogger } from '../utils/logger.js';
import { getDbClient, isSupabaseConfigured } from '../db/client.js';
import { config } from '../config/env.js';
import { browserManager } from './browserManager.js';
import { getRetryReason, isAutomaticRetryAllowed } from './submissionRetry.js';
import { extractTenantKey, tenantRateLimiter } from './tenantRateLimiter.js';
import {
  recoverApplicationAfterInterruption,
  type InterruptionRecoveryOutcome,
} from '../db/applicationRecovery.js';

const log = createLogger('Submitter Pool');

export interface SubmitterPoolOptions {
  pollIntervalMs?: number;
  dequeueFn?: () => Promise<ApplicationRow | null>;
  updateStatusFn?: (id: string, status: any, extra?: any) => Promise<boolean>;
  submitFn?: (applicationId: string, options: LiveSubmitOptions) => Promise<LiveSubmitResult>;
  submitAshbyFn?: (application: ApplicationRow, options: { headless?: boolean }) => Promise<LiveSubmitResult>;
  submitLeverFn?: (application: ApplicationRow, options: { headless?: boolean; updateStatusFn?: SubmitterPoolOptions['updateStatusFn'] }) => Promise<LiveSubmitResult>;
  requeueFn?: typeof requeueApplicationForRetry;
  recoverForShutdownFn?: (id: string) => Promise<InterruptionRecoveryOutcome>;
  launchFailureCooldownMs?: number;
  poolSize?: number;
}

interface QueuedSubmission {
  application: ApplicationRow;
  resolve: (result: LiveSubmitResult) => void;
  reject: (error: Error) => void;
}

export class SubmitterPool {
  private readonly pollIntervalMs: number;
  private readonly dequeueFn: () => Promise<ApplicationRow | null>;
  private readonly updateStatusFn: (id: string, status: any, extra?: any) => Promise<boolean>;
  private readonly submitFn: (applicationId: string, options: LiveSubmitOptions) => Promise<LiveSubmitResult>;
  private readonly submitAshbyFn: (application: ApplicationRow, options: { headless?: boolean }) => Promise<LiveSubmitResult>;
  private readonly submitLeverFn: (application: ApplicationRow, options: { headless?: boolean; updateStatusFn?: SubmitterPoolOptions['updateStatusFn'] }) => Promise<LiveSubmitResult>;
  private readonly requeueFn: typeof requeueApplicationForRetry;
  private readonly recoverForShutdownFn: (id: string) => Promise<InterruptionRecoveryOutcome>;
  private readonly poolSize: number;
  private readonly launchFailureCooldownMs: number;
  private launchFailureCooldownUntil = 0;
  private readonly lanes: QueuedSubmission[][];
  private readonly workerBusy: boolean[];
  private readonly inFlightApplicationIds = new Set<string>();
  private nextWorkerIndex = 0;
  private pendingAssignments = 0;
  private isRunning = false;
  private isStopping = false;
  private heartbeatInterval: NodeJS.Timeout | null = null;
  private signalHandlerAttached = false;
  private stopPromise: Promise<void> | null = null;
  private workerSupervisorTasks: Array<Promise<void> | undefined> = [];
  private dispatchTask: Promise<void> | null = null;

  constructor(options: SubmitterPoolOptions = {}) {
    this.pollIntervalMs = options.pollIntervalMs ?? 2000;
    this.dequeueFn = options.dequeueFn ?? getNextQueuedApplicationForRoundRobin;
    this.updateStatusFn = options.updateStatusFn ?? updateStatus;
    this.submitFn = options.submitFn ?? runLiveSubmit;
    this.submitAshbyFn = options.submitAshbyFn ?? submitAshbyApplication;
    this.submitLeverFn = options.submitLeverFn ?? submitLeverApplication;
    this.requeueFn = options.requeueFn ?? requeueApplicationForRetry;
    this.recoverForShutdownFn = options.recoverForShutdownFn ?? recoverApplicationAfterInterruption;
    this.launchFailureCooldownMs = options.launchFailureCooldownMs ?? 30000;
    const poolSize = options.poolSize ?? parseInt(config.SUBMISSION_POOL_SIZE ?? '3', 10);
    this.poolSize = Number.isInteger(poolSize) && poolSize > 0 ? Math.min(poolSize, 6) : 3;
    this.lanes = Array.from({ length: this.poolSize }, () => []);
    this.workerBusy = Array.from({ length: this.poolSize }, () => false);
  }

  private async writeHeartbeat(statusOverride?: string): Promise<void> {
    if (!isSupabaseConfigured()) return;
    try {
      const snap = this.getSnapshot();
      const browserStats = browserManager.getStats();
      const replicaId = (process.env.RAILWAY_REPLICA_ID || '').trim();
      const serviceName = replicaId ? `submitter_pool:${replicaId}` : 'submitter_pool';
      const payload = {
        service_name: serviceName,
        status: statusOverride ?? (snap.running ? 'running' : 'stopped'),
        worker_count: snap.workerCount,
        idle_count: snap.idleCount,
        in_flight_count: snap.inFlightCount,
        in_flight_ids: snap.inFlightIds,
        lane_lengths: snap.laneLengths,
        browser_active_count: browserStats.activeCount,
        browser_waiting_count: browserStats.waitingCount,
        browser_max_count: browserStats.maxBrowsers,
        updated_at: new Date().toISOString(),
      };
      await getDbClient()
        .from('gh_system_worker_heartbeats')
        .upsert(payload, { onConflict: 'service_name' });
    } catch (err: any) {
      log.warn(`[Submitter Pool] Heartbeat write failed: ${err.message}`);
    }
  }

  public start(): void {
    if (this.isRunning) {
      return;
    }

    this.isRunning = true;
    for (let index = 0; index < this.poolSize; index += 1) {
      // Stagger worker start to avoid simultaneous Playwright launch spikes
      const delayMs = index * 1500;
      setTimeout(() => {
        if (this.isRunning) {
          this.workerSupervisorTasks[index] = this.startWorkerSupervisor(index);
        }
      }, delayMs);
    }
    this.dispatchTask = this.dispatchQueue();

    void this.writeHeartbeat('running');
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
    }
    this.heartbeatInterval = setInterval(() => {
      void this.writeHeartbeat();
    }, 5000);
    this.heartbeatInterval.unref?.();

    if (!this.signalHandlerAttached) {
      this.signalHandlerAttached = true;
      const onSignal = async (sig: string) => {
        try {
          await this.handleShutdownSignal(sig);
        } catch (sigErr: unknown) {
          log.error(`[Submitter Pool] Error handling shutdown signal ${sig}:`, sigErr instanceof Error ? sigErr.message : String(sigErr));
        }
      };
      process.once('SIGTERM', () => void onSignal('SIGTERM'));
      process.once('SIGINT', () => void onSignal('SIGINT'));
    }
  }

  public async handleShutdownSignal(signal: string): Promise<void> {
    log.info(`[Pool] Received ${signal}. Executing shutdown recovery...`);
    await this.stop();
  }

  public stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.stopPromise = this.stopInternal().finally(() => {
      this.stopPromise = null;
    });
    return this.stopPromise;
  }

  private async stopInternal(): Promise<void> {
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = null;
    }
    this.isStopping = true;
    this.isRunning = false;

    // Drop assignments not yet picked up by a worker, then wait for active submissions.
    for (let i = 0; i < this.poolSize; i++) this.lanes[i] = [];
    await this.dispatchTask;
    await Promise.all(this.workerSupervisorTasks.filter((task): task is Promise<void> => Boolean(task)));
    this.dispatchTask = null;
    this.workerSupervisorTasks = [];

    // Recover each row from its persisted state; never assume APPLYING means submit did not occur.
    if (this.inFlightApplicationIds.size > 0) {
      const idsToRecover = Array.from(this.inFlightApplicationIds);
      log.info(`[Pool] Shutting down: checking ${idsToRecover.length} in-flight applications for safe recovery...`);
      for (const id of idsToRecover) {
        try {
          const outcome = await this.recoverForShutdownFn(id);
          if (outcome === 'requeued') {
            log.info(`[Pool] Recovered ${id} APPLYING → QUEUED on shutdown`);
          } else if (outcome === 'proof_pending') {
            log.info(`[Pool] Recovered ${id} APPLYING → EMAIL_PROOF_PENDING on shutdown`);
          } else if (outcome === 'held') {
            log.warn(`[Pool] Holding ${id} on shutdown because submission evidence needs review`);
          } else if (outcome === 'unchanged') {
            log.info(`[Pool] Left ${id} unchanged during shutdown recovery`);
          } else {
            log.warn(`[Pool] Could not safely recover ${id} during shutdown`);
            continue;
          }
          this.inFlightApplicationIds.delete(id);
        } catch (err: any) {
          log.warn(`[Pool] Error reverting ${id} on shutdown: ${err.message}`);
        }
      }
    }

    for (let i = 0; i < this.poolSize; i++) {
      this.workerBusy[i] = false;
    }
    this.pendingAssignments = 0;
    this.isStopping = false;

    await this.writeHeartbeat('stopped');
  }

  public getSnapshot(): {
    running: boolean;
    workerCount: number;
    idleCount: number;
    pendingAssignments: number;
    inFlightCount: number;
    inFlightIds: string[];
    laneLengths: number[];
  } {
    return {
      running: this.isRunning,
      workerCount: this.poolSize,
      idleCount: this.getIdleCount(),
      pendingAssignments: this.pendingAssignments,
      inFlightCount: this.inFlightApplicationIds.size,
      inFlightIds: Array.from(this.inFlightApplicationIds),
      laneLengths: this.lanes.map((lane) => lane.length),
    };
  }

  public getIdleWorkerIndices(): number[] {
    const idle: number[] = [];
    for (let i = 0; i < this.poolSize; i++) {
      if (!this.workerBusy[i] && this.lanes[i].length === 0) {
        idle.push(i);
      }
    }
    return idle;
  }

  public getIdleCount(): number {
    return this.getIdleWorkerIndices().length;
  }

  public async enqueue(application: ApplicationRow): Promise<LiveSubmitResult> {
    const idleIndices = this.getIdleWorkerIndices();
    const workerIndex = idleIndices.length > 0 ? idleIndices[0] : (this.nextWorkerIndex++ % this.poolSize);
    const appRef = application.id || application.applywizz_id;
    this.inFlightApplicationIds.add(appRef);
    this.workerBusy[workerIndex] = true;
    this.pendingAssignments = this.inFlightApplicationIds.size;
    log.info(
      `[Submitter] Worker ${workerIndex + 1} assigned app-${appRef} | ${this.getIdleCount()} idle.`
    );

    return new Promise<LiveSubmitResult>((resolve, reject) => {
      this.lanes[workerIndex].push({ application, resolve, reject });
    });
  }

  public async dispatchOnce(): Promise<{ idleWorkers: number; dequeued: number; inFlight: number }> {
    const now = Date.now();
    if (now < this.launchFailureCooldownUntil) {
      const remainingMs = this.launchFailureCooldownUntil - now;
      log.warn(
        `[Pool] ⏳ Launch failure circuit breaker active (${Math.ceil(remainingMs / 1000)}s remaining); skipping dequeue to allow container process reclamation.`
      );
      return {
        idleWorkers: this.getIdleCount(),
        dequeued: 0,
        inFlight: this.inFlightApplicationIds.size,
      };
    }

    try {
      await recoverStaleApplyingApplications();
    } catch (recoverErr: unknown) {
      log.warn('[Submitter Pool] Failed to recover stale applying applications:', recoverErr instanceof Error ? recoverErr.message : String(recoverErr));
    }

    const idleWorkerIndices = this.getIdleWorkerIndices();
    const idleCount = idleWorkerIndices.length;
    let dequeuedCount = 0;

    if (idleCount > 0) {
      for (const workerIndex of idleWorkerIndices) {
        if (this.isStopping) break;

        const application = await this.dequeueFn();
        if (!application) {
          break; // No more QUEUED applications in database
        }

        const appRef = application.id || application.applywizz_id;
        if (this.isStopping) {
          // dequeueFn may have atomically changed QUEUED to APPLYING before stop began.
          // Track that claim so stop() can recover it from persisted evidence.
          this.inFlightApplicationIds.add(appRef);
          this.pendingAssignments = this.inFlightApplicationIds.size;
          break;
        }

        if (this.inFlightApplicationIds.has(appRef)) {
          log.warn(
            `[Queue] Skipping app-${appRef} — already in flight on another worker (duplicate dequeue).`
          );
          continue;
        }

        dequeuedCount += 1;
        this.inFlightApplicationIds.add(appRef);
        this.workerBusy[workerIndex] = true;
        this.pendingAssignments = this.inFlightApplicationIds.size;

        log.info(
          `[Submitter] Worker ${workerIndex + 1} assigned app-${appRef} | ${this.getIdleCount()} idle.`
        );

        this.lanes[workerIndex].push({
          application,
          resolve: () => {},
          reject: () => {},
        });
      }
    }

    log.info(
      `[Pool] dispatch: idleWorkers=${this.getIdleCount()} dequeued=${dequeuedCount} inFlight=${this.inFlightApplicationIds.size}`
    );

    return {
      idleWorkers: this.getIdleCount(),
      dequeued: dequeuedCount,
      inFlight: this.inFlightApplicationIds.size,
    };
  }

  private async dispatchQueue(): Promise<void> {
    while (this.isRunning) {
      try {
        await this.dispatchOnce();
      } catch (error) {
        log.error(`[Submitter] Queue acquisition failed: ${(error as Error).message}`);
      }
      await this.sleep(this.pollIntervalMs);
    }
  }

  private async startWorkerSupervisor(workerIndex: number): Promise<void> {
    const workerNumber = workerIndex + 1;
    while (this.isRunning) {
      try {
        await this.runWorker(workerIndex);
      } catch (err: any) {
        log.error(
          `[Submitter] Worker ${workerNumber} loop exited unexpectedly: ${err?.message || err}. Respawning in 1000ms...`
        );
      }
      if (!this.isRunning) break;
      await this.sleep(1000);
    }
  }

  private async runWorker(workerIndex: number): Promise<void> {
    const workerNumber = workerIndex + 1;
    while (this.isRunning || this.lanes[workerIndex].length > 0) {
      const work = this.lanes[workerIndex].shift();
      if (!work) {
        this.workerBusy[workerIndex] = false;
        await this.sleep(50);
        continue;
      }

      this.workerBusy[workerIndex] = true;
      const { application } = work;
      const applicationId = application.id || application.applywizz_id;
      const tenantKey = extractTenantKey(application);
      try {
        await this.updateStatusFn(applicationId, 'APPLYING', {
          job_url: application.job_url,
        });
        log.info(
          `[Submitter] 🚀 Starting submission for app-${applicationId} (${application.applywizz_id || 'unknown'}) [${application.job_url || ''}]`
        );
        await logQueueStatusChange(applicationId, 'QUEUED', 'APPLYING');

        // Enforce global tenant-level rate limiting across workers to prevent ATS anti-bot bursts
        await tenantRateLimiter.waitForCooldown(tenantKey);

        const result =
          application.ats === 'ashby'
            ? await this.submitAshbyFn(application, { headless: true })
            : application.ats === 'lever'
            ? await this.submitLeverFn(application, { headless: true, updateStatusFn: this.updateStatusFn })
            : await this.submitFn(applicationId, {
                headless: true,
                jobUrl: application.job_url,
              });
        work.resolve(result);
        if (result.status === 'APPLIED') {
          const proofTag = result.hasEmailProof ? '[email proof captured]' : '[web proof captured]';
          log.info(
            `[Submitter] ✅ Terminal Status → SUCCESS ${proofTag} (app-${applicationId})`
          );
          await logQueueStatusChange(applicationId, 'APPLYING', 'APPLIED');
        } else if (result.status === 'EMAIL_PROOF_PENDING') {
          log.info(
            `[Submitter] ✅ Terminal Status → SUCCESS [web proof captured] (app-${applicationId}, awaiting background email confirmation)`
          );
        } else if (result.status === 'OTP_REQUIRED') {
          log.info(
            `[Submitter] 🔢 Terminal Status → OTP_REQUIRED (app-${applicationId}, routed to OTP service)`
          );
        } else if (result.status === 'FAILED') {
          const failureMessage = result.errorMessage || 'Submission execution failed.';
          if (
            /captcha|challenge|turnstile|recaptcha|hcaptcha/i.test(failureMessage) ||
            ((result as any).telemetry?.challengeType && (result as any).telemetry.challengeType !== 'none')
          ) {
            tenantRateLimiter.recordCaptcha(tenantKey);
          }
          log.warn(
            `[Submitter] ❌ Terminal Status → FAILURE (app-${applicationId}) - reason: ${failureMessage}`
          );
          const retryReason = getRetryReason(result);
          let finalStatus = 'FAILED';
          const submissionUncertain = Boolean(result.submissionIntentAttempted || result.submitClicked);
          if (submissionUncertain) {
            finalStatus = 'APPLYING';
            log.warn(`[Submitter] Holding app-${applicationId} in APPLYING because its final submit action may have reached the ATS.`);
          } else if (isAutomaticRetryAllowed(retryReason)) {
            if (retryReason === 'BROWSER_LAUNCH_FAILED' && this.launchFailureCooldownMs > 0) {
              this.launchFailureCooldownUntil = Date.now() + this.launchFailureCooldownMs;
              log.warn(
                `[Pool] ⚠️ Browser launch failure encountered for app-${applicationId}. Engaging ${this.launchFailureCooldownMs}ms cooldown before next dequeue.`
              );
            }
            const retryOutcome = await this.requeueFn(
              applicationId,
              failureMessage,
              retryReason,
              application.job_url
            );
            finalStatus = retryOutcome.requeued ? 'QUEUED' : 'FAILED';
          } else if (application.ats !== 'lever') {
            try {
              await this.updateStatusFn(applicationId, 'FAILED', {
                error_message: failureMessage,
                job_url: application.job_url,
                proof_failed_url: result.proofFailedUrl,
              });
            } catch (statusError) {
              log.warn(
                `[Submitter] Worker ${workerNumber} status update failed for app-${applicationId}: ${(statusError as Error).message}`
              );
            }
          }
          await logQueueStatusChange(applicationId, 'APPLYING', finalStatus);
          this.emitFailure(application, failureMessage, result);
        } else if (result.status === 'CAPTCHA_REQUIRED') {
          tenantRateLimiter.recordCaptcha(tenantKey);
          log.warn(
            `[Submitter] 🧩 Terminal Status → CAPTCHA_REQUIRED (app-${applicationId}) - held for operator re-dispatch`
          );
          await logQueueStatusChange(applicationId, 'APPLYING', 'CAPTCHA_REQUIRED');
        } else if (result.status === 'SKIPPED' || result.status === 'FILTERED_OUT') {
          log.info(
            `[Submitter] ⏭️ Terminal Status → ${result.status} (app-${applicationId}) - reason: ${result.errorMessage}`
          );
          await logQueueStatusChange(applicationId, 'APPLYING', result.status);
        } else if (result.status === 'QUEUED') {
          await logQueueStatusChange(applicationId, 'APPLYING', 'QUEUED');
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (
          /captcha|challenge|turnstile|recaptcha|hcaptcha/i.test(message) ||
          (error as any)?.classification === 'EXTERNAL_POLICY:INTERACTIVE_CHALLENGE'
        ) {
          tenantRateLimiter.recordCaptcha(tenantKey);
        }
        let finalStatus = 'FAILED';
        const retryReason = getRetryReason(error instanceof Error ? error : String(error));
        if (isAutomaticRetryAllowed(retryReason)) {
          if (retryReason === 'BROWSER_LAUNCH_FAILED' && this.launchFailureCooldownMs > 0) {
            this.launchFailureCooldownUntil = Date.now() + this.launchFailureCooldownMs;
            log.warn(
              `[Pool] ⚠️ Browser launch failure encountered for app-${applicationId}. Engaging ${this.launchFailureCooldownMs}ms cooldown before next dequeue.`
            );
          }
          try {
            const retryOutcome = await this.requeueFn(
              applicationId,
              message,
              retryReason,
              application.job_url
            );
            finalStatus = retryOutcome.requeued ? 'QUEUED' : 'FAILED';
          } catch (statusError) {
            log.error(`[Submitter] Worker ${workerNumber} retry requeue failed: ${(statusError as Error).message}`);
            try {
              await this.updateStatusFn(applicationId, 'FAILED', {
                error_message: message,
                job_url: application.job_url,
              });
            } catch (fallbackError) {
              log.error(`[Submitter] Worker ${workerNumber} fallback status update failed: ${(fallbackError as Error).message}`);
            }
          }
        } else if (application.ats !== 'lever') {
          try {
            await this.updateStatusFn(applicationId, 'FAILED', {
              error_message: message,
              job_url: application.job_url,
            });
          } catch (statusError) {
            log.error(`[Submitter] Worker ${workerNumber} status update failed: ${(statusError as Error).message}`);
          }
        }
        await logQueueStatusChange(applicationId, 'APPLYING', finalStatus);
        this.emitFailure(application, message);
        work.reject(error instanceof Error ? error : new Error(message));
      } finally {
        this.inFlightApplicationIds.delete(applicationId);
        this.workerBusy[workerIndex] = false;
        this.pendingAssignments = this.inFlightApplicationIds.size;
        log.info(`[Submitter] Worker ${workerNumber} released ${applicationId} | ${this.getIdleCount()} idle.`);
      }
    }
    this.workerBusy[workerIndex] = false;
  }

  private emitFailure(application: ApplicationRow, reason: string, result?: LiveSubmitResult): void {
    wsManager.emitApplicationFailed({
      appId: application.id || application.applywizz_id,
      reason,
      jobUrl: application.job_url,
      applywizzId: application.applywizz_id,
      companyName: application.company_name || undefined,
      jobTitle: application.job_title || undefined,
      proofFailedUrl: result?.proofFailedUrl,
    });
  }

  private sleep(milliseconds: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, milliseconds));
  }
}
