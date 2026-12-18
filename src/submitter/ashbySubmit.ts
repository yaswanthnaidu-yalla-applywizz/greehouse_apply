/**
 * @fileoverview End-to-End Submission Engine for Ashby ATS Applications.
 */

import fs from 'fs';
import path from 'path';
import type { Page } from 'playwright';
import type {
  ApplicationRow,
  ApplicationStatus,
  AshbySubmissionStage,
  AshbySubmissionTelemetry,
  VerificationFailureDetails,
} from '../db/applications/types.js';
import { updateStatus } from '../db/applications/crud.js';
import { clickWithPersistedSubmissionIntent, recordSubmissionIntent } from '../db/applicationRecovery.js';
import { getProfile } from '../db/profiles.js';
import { getDbClient, isSupabaseConfigured } from '../db/client.js';
import {
  buildAshbyProxyConfig,
  resolveCountryCode,
  verifyProxyPreflight,
  type ProxyPreflightResult,
  type ProxyConfig,
} from './ashbyProxy.js';
import { fillAshbyForm, glideCursor, sleep, verifyRequiredFieldsCommitted } from './ashbyFormFiller.js';
import { browserManager } from './browserManager.js';
import { downloadResumeTempFile, uploadProof, uploadFailedScreenshot } from '../db/storage.js';
import { createLogger, haltWithDevAlert } from '../utils/logger.js';
import { isSandboxTestMode } from '../config/sandboxTestMode.js';
import { buildResumeSubmissionFilename } from '../utils/resumeNaming.js';
import { observeAtsVerification, type VerificationProvider } from './atsVerification.js';
import { solveCaptchaIfPresent } from './captcha/captchaSolver.js';
import { toAshbyApplicationUrl } from '../scanner/atsDetector.js';
import type { LiveSubmitResult } from './liveSubmit.js';
import { isAshbySubmissionRetryAllowed } from './submissionRetry.js';
import { classifyRequiredFieldFailure } from '../utils/failureDiagnostics.js';
import { remediateUncommittedFields } from './realtimeRemediator.js';
import {
  captureAndSaveEmailProof,
  startEmailProofPolling,
} from '../services/inbox/inboxPoller.js';

const log = createLogger('AshbySubmit');

export function shouldAttemptApifyPreflightFallback(
  primaryIsMassive: boolean,
  apifyString: string | undefined,
  preflight: { success: boolean; error?: string }
): boolean {
  return primaryIsMassive && Boolean(apifyString?.trim()) && !preflight.success;
}

export async function preflightFallback<TPage>(options: {
  page: TPage;
  preflight: ProxyPreflightResult;
  shouldFallback: boolean;
  releaseCurrent: () => Promise<void>;
  acquireFallback: () => Promise<TPage>;
  verify: (page: TPage) => Promise<ProxyPreflightResult>;
  onFallbackError?: (error: unknown) => void;
}): Promise<{ page: TPage; preflight: ProxyPreflightResult }> {
  let { page, preflight } = options;
  if (!preflight.success && options.shouldFallback) {
    try {
      await options.releaseCurrent();
      page = await options.acquireFallback();
      preflight = await options.verify(page);
    } catch (error) {
      options.onFallbackError?.(error);
    }
  }
  return { page, preflight };
}

export async function waitForAshbyApplicationReady(page: Page, timeoutMs = 35000): Promise<void> {
  const startTime = Date.now();

  // 0. Fast check for closed / 404 postings
  const pageText = await page.evaluate(() => (document.body ? document.body.innerText : '')).catch(() => '');
  if (/404|no longer (?:available|active|accepting)|position has been filled|page not found|posting.*inactive|job (?:not found|is closed|has ended)|this (?:position|job) is closed/i.test(pageText)) {
    const err: any = new Error('Job not found or no longer accepting applications on Ashby (404/closed)');
    err.code = 'JOB_CLOSED';
    err.stage = 'PAGE_LOAD';
    err.classification = 'DATA_FAULT:JOB_CLOSED';
    throw err;
  }

  // 1. If loading spinner is present, wait for it to detach
  try {
    const spinner = page.locator('.ashby-loading-spinner, svg[class*="loading-spinner"]');
    if ((await spinner.count()) > 0 && (await spinner.first().isVisible().catch(() => false))) {
      await spinner.first().waitFor({ state: 'detached', timeout: Math.min(30000, timeoutMs) }).catch(() => {});
    }
  } catch {}

  // 2. Check if form field is already mounted
  const formField = page.locator('[data-field-path]').first();
  if ((await formField.count().catch(() => 0)) > 0 && (await formField.isVisible().catch(() => false))) {
    return;
  }

  // 3. Auto-transition from Overview tab if application form is hidden
  const applyButtonSelectors = [
    'button:has-text("Apply for this Job")',
    '.ashby-application-form-overview-apply-button',
    '[role="tab"]:has-text("Application")',
    'button:has-text("Apply")',
  ];

  for (const sel of applyButtonSelectors) {
    try {
      const btn = page.locator(sel).first();
      if ((await btn.count()) > 0 && (await btn.isVisible().catch(() => false))) {
        log.info(`[AshbySubmit] Transitioning from Overview tab using selector "${sel}"`);
        await btn.click({ timeout: 5000 }).catch(() => {});
        break;
      }
    } catch {}
  }

  // 4. Wait for form field to mount within remaining window
  const elapsed = Date.now() - startTime;
  const remainingMs = Math.max(1000, timeoutMs - elapsed);
  try {
    await page.waitForSelector('[data-field-path]', { timeout: remainingMs });
  } catch {
    const fieldCount = await page.locator('[data-field-path]').count().catch(() => 0);
    if (fieldCount === 0) {
      throw new Error(`Ashby application form readiness timed out after ${timeoutMs}ms`);
    }
  }
}

export function capTelemetryMetadata(
  telemetry: AshbySubmissionTelemetry,
  maxBytes = 1024
): Record<string, unknown> {
  let metadata: Record<string, unknown> = { ...telemetry };
  let metaStr = JSON.stringify(metadata);
  if (Buffer.byteLength(metaStr, 'utf8') <= maxBytes) {
    return metadata;
  }
  if (metadata.errorMessage && typeof metadata.errorMessage === 'string') {
    metadata.errorMessage = (metadata.errorMessage as string).slice(0, 200);
    metaStr = JSON.stringify(metadata);
    if (Buffer.byteLength(metaStr, 'utf8') <= maxBytes) {
      return metadata;
    }
  }
  metadata = {
    stage: telemetry.stage,
    proxyOutcome: telemetry.proxyOutcome,
    failureCategory: telemetry.failureCategory,
    deployedCommit: telemetry.deployedCommit,
    exitIpHash: telemetry.exitIpHash,
    proxyRegion: telemetry.proxyRegion,
    committedFieldCount: telemetry.committedFieldCount,
    challengeType: telemetry.challengeType,
    submitResponseStatus: telemetry.submitResponseStatus,
    capturedAt: telemetry.capturedAt,
    submitClickedAt: telemetry.submitClickedAt,
    submitClicked: telemetry.submitClicked,
  };
  metaStr = JSON.stringify(metadata);
  if (Buffer.byteLength(metaStr, 'utf8') <= maxBytes) {
    return metadata;
  }
  return {
    stage: telemetry.stage,
    proxyOutcome: telemetry.proxyOutcome,
    failureCategory: telemetry.failureCategory,
    capturedAt: telemetry.capturedAt,
    submitClickedAt: telemetry.submitClickedAt,
    submitClicked: telemetry.submitClicked,
  };
}

export interface ChallengeDetectionResult {
  detected: boolean;
  challengeType?: 'hcaptcha' | 'turnstile' | 'recaptcha' | 'unknown';
  details?: string;
}

export async function detectInteractiveChallenge(page: Page): Promise<ChallengeDetectionResult> {
  if (!page || (typeof page.isClosed === 'function' && page.isClosed())) {
    return { detected: false };
  }
  const observation = await observeAtsVerification(page, 'ashby');
  if (observation.kind !== 'interactive') return { detected: false };
  return {
    detected: true,
    challengeType: observation.provider,
    details: `Detected ${observation.evidence} evidence for interactive ${observation.provider} verification`,
  };
}

async function throwIfAshbyChallenge(page: Page, stage: string, proxy?: ProxyConfig): Promise<void> {
  const challenge = await detectInteractiveChallenge(page);
  if (!challenge.detected) return;

  const outcome = await solveCaptchaIfPresent({
    ats: 'ashby',
    page,
    proxy,
    allowPassive: false,
  });

  if (outcome.status === 'solved') {
    const recheck = await detectInteractiveChallenge(page);
    if (!recheck.detected) return;
  }

  const error: Error & { stage?: string; classification?: string; challengeType?: VerificationProvider } = new Error(
    `External policy block: Interactive ${challenge.challengeType || 'unknown'} CAPTCHA detected during ${stage}`,
  );
  error.stage = stage;
  error.classification = 'EXTERNAL_POLICY:INTERACTIVE_CHALLENGE';
  error.challengeType = challenge.challengeType || 'unknown';
  throw error;
}

export interface ConfirmationWaitOptions {
  timeoutMs?: number;
  graceWindowMs?: number;
  pollIntervalMs?: number;
  proxy?: ProxyConfig;
  onChallengeDetected?: (challenge: ChallengeDetectionResult) => void;
}

export async function waitForSubmitConfirmation(
  page: Page,
  options: ConfirmationWaitOptions = {}
): Promise<boolean> {
  const timeoutMs = options.timeoutMs ?? 75000;
  const graceWindowMs = options.graceWindowMs ?? 3000;
  const pollIntervalMs = options.pollIntervalMs ?? 1500;
  const startTime = Date.now();

  while (Date.now() - startTime < timeoutMs) {
    const pageText = (await page.textContent('body').catch(() => '')) || '';
    const url = page.url();
    const title = (await page.title().catch(() => '')) || '';

    const hasConfirmationText =
      /(?:thank\s+(?:you|s)\s+(?:for|to)|thanks\s+for|application\s+(?:was\s+|has\s+been\s+)?(?:received|submitted)|successfully\s+(?:submitted|received)|we(?:'ve|\s+have)\s+received\s+your\s+application)/i.test(
        pageText
      );
    const hasSuccessElement =
      (await page
        .locator('div[class*="success"], .ashby-application-form-success')
        .count()
        .catch(() => 0)) > 0;

    if (
      hasConfirmationText ||
      hasSuccessElement ||
      url.includes('/confirmation') ||
      /success|thank/i.test(title)
    ) {
      return true;
    }

    // Check for interactive challenge after mandatory grace window
    if (Date.now() - startTime >= graceWindowMs) {
      const challenge = await detectInteractiveChallenge(page);
      if (challenge.detected) {
        if (options.onChallengeDetected) {
          options.onChallengeDetected(challenge);
        }

        const outcome = await solveCaptchaIfPresent({
          ats: 'ashby',
          page,
          proxy: options.proxy,
          allowPassive: false,
        });

        if (outcome.status === 'solved') {
          await page.waitForTimeout(2000);
          continue;
        }

        const challengeType = challenge.challengeType || 'unknown';
        const challengeErr: any = new Error(
          `External policy block: Interactive ${challengeType} CAPTCHA intercepted submit`
        );
        challengeErr.stage = 'WAIT_CONFIRMATION';
        challengeErr.classification = 'EXTERNAL_POLICY:INTERACTIVE_CHALLENGE';
        challengeErr.challengeType = challengeType;
        throw challengeErr;
      }
    }

    await page.waitForTimeout(pollIntervalMs);
  }

  return false;
}

export async function submitAshbyApplication(
  application: ApplicationRow,
  options: {
    headless?: boolean;
    preloadedResumePath?: string;
    updateStatusFn?: (id: string, status: any, extra?: any) => Promise<any>;
    recordSubmissionIntentFn?: (id: string) => Promise<string>;
  } = {}
): Promise<LiveSubmitResult & { telemetry?: AshbySubmissionTelemetry }> {
  if (isSandboxTestMode()) {
    throw new Error('Live submissions are disabled in sandbox test mode.');
  }

  const applicationId = application.id || application.applywizz_id;
  const targetAppId = application.id || applicationId;
  const isHeadless = options.headless ?? (process.env.RAILWAY_ENV === 'true' || process.env.HEADLESS !== 'false');
  const deployedCommit = process.env.RAILWAY_GIT_COMMIT_SHA || process.env.GIT_COMMIT_SHA || 'local';
  const statusUpdater = options.updateStatusFn || updateStatus;

  // Pre-submission guard: Ensure resolved_fields is not empty
  if (!Array.isArray(application.resolved_fields) || application.resolved_fields.length === 0) {
    const emptyErr: any = new Error(
      `Cannot submit Ashby application ${applicationId}: resolved_fields is empty or missing.`
    );
    emptyErr.stage = 'PREFLIGHT';
    emptyErr.classification = 'DATA_FAULT:EMPTY_RESOLVED_FIELDS';
    throw emptyErr;
  }

  log.info(`[AshbySubmit] 🚀 Starting Ashby submission for ${application.applywizz_id} [${application.job_url}]`);

  let stage: AshbySubmissionStage = 'PREFLIGHT';
  let exitIpHash: string | undefined;
  let proxyRegion: string | undefined;
  let committedFieldCount: number | undefined;
  let challengeType: 'none' | 'hcaptcha' | 'turnstile' | 'recaptcha' | 'unknown' = 'none';
  let submitResponseStatus: number | undefined;
  let proxyOutcome: AshbySubmissionTelemetry['proxyOutcome'];
  let submitClickedAt: string | null = null;
  let submitClicked = false;
  let submissionIntentAttempted = false;

  let managedBrowser: any = null;
  let context: any = null;
  let page: any = null;
  let resumeLocalPath = '';
  let shouldCleanupResume = false;

  try {
    // 1. Check & Build mandatory DataImpulse proxy
    const profile = await getProfile(application.applywizz_id);
    if (!profile) {
      throw new Error(`Profile not found for candidate ${application.applywizz_id}`);
    }

    let proxyConfig;
    let countryCode: string | undefined;
    let primaryIsMassive = false;
    try {
      countryCode = resolveCountryCode(profile);
      proxyRegion = countryCode;
      proxyConfig = buildAshbyProxyConfig(profile);
      primaryIsMassive = Boolean(
        process.env.MASSIVE_USERNAME?.trim() &&
          process.env.MASSIVE_PASSWORD?.trim()
      );
    } catch (proxyErr: any) {
      haltWithDevAlert('AshbySubmit', `Cannot submit Ashby without proxy: ${proxyErr.message}`);
      throw proxyErr;
    }

    // 2. Prepare resume temp file with standardized domain-specific naming
    if (options.preloadedResumePath && fs.existsSync(options.preloadedResumePath)) {
      resumeLocalPath = options.preloadedResumePath;
    } else {
      resumeLocalPath = await downloadResumeTempFile(application.applywizz_id);
      shouldCleanupResume = true;
      if (!resumeLocalPath || !fs.existsSync(resumeLocalPath)) {
        throw new Error(`Failed to download resume temp file for ${application.applywizz_id}`);
      }
      const resumeFilename = buildResumeSubmissionFilename(
        profile,
        application.job_title,
        application.company_name
      );
      const renamedResumePath = path.join(path.dirname(resumeLocalPath), resumeFilename);
      if (resumeLocalPath !== renamedResumePath) {
        if (fs.existsSync(renamedResumePath)) {
          try {
            fs.unlinkSync(renamedResumePath);
          } catch {}
        }
        fs.renameSync(resumeLocalPath, renamedResumePath);
        resumeLocalPath = renamedResumePath;
      }
    }

    if (targetAppId) {
      await statusUpdater(targetAppId, 'APPLYING');
    }

    managedBrowser = await browserManager.acquireBrowser({
      headless: isHeadless,
      proxy: {
        server: proxyConfig.server,
        username: proxyConfig.username,
        password: proxyConfig.password,
      },
      args: [
        '--disable-blink-features=AutomationControlled',
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        ...(isHeadless ? [] : ['--start-maximized', '--window-position=50,50']),
      ],
    });

    const isMac = process.platform === 'darwin';
    const userAgent = isMac
      ? 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36'
      : 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';

    context = await browserManager.createSterileContext(managedBrowser.browser, {
      viewport: { width: 1440, height: 900 },
      userAgent,
      timezoneId: 'America/New_York',
      locale: 'en-US',
    });

    const attachResponseListener = (targetPage: any) => {
      targetPage.on('response', (response: any) => {
        try {
          const url = response.url().toLowerCase();
          if (url.includes('submitapplication') || url.includes('submit-application')) {
            submitResponseStatus = response.status();
          } else if (url.includes('graphql')) {
            const postData = response.request().postData() || '';
            if (postData.includes('SubmitApplication') || postData.includes('submitApplication')) {
              submitResponseStatus = response.status();
            }
          }
        } catch {
          // ignore
        }
      });
    };

    page = await context.newPage();
    attachResponseListener(page);

    // 2.5 Verify proxy preflight probe (with automatic fallback on 471 route error / city exhaustion)
    stage = 'PREFLIGHT';
    log.info(`[AshbySubmit] Probing proxy preflight for ${applicationId} (${countryCode})...`);
    let preflight = await verifyProxyPreflight(page, countryCode);
    proxyOutcome = preflight.outcome;
    if (!preflight.success) {
      log.warn(`[AshbySubmit] ⚠️ Proxy preflight initial attempt failed for ${applicationId}: ${preflight.error}.`);

      const isRouteFailure = /471|no_route|route_match|status.*471/i.test(preflight.error || '');
      if (isRouteFailure || profile.location) {
        log.info(`[AshbySubmit] 🔄 Attempting preflight fallback to country-wide routing without city constraint...`);
        try {
          if (page && !page.isClosed()) await page.close().catch(() => {});
          if (managedBrowser) await browserManager.releaseBrowser(managedBrowser.browserId).catch(() => {});
          managedBrowser = null;
          page = null;

          // Build country-level fallback without city constraint
          proxyConfig = buildAshbyProxyConfig(profile, { includeCity: false, deviceType: 'residential' });
          managedBrowser = await browserManager.acquireBrowser({
            headless: isHeadless,
            proxy: {
              server: proxyConfig.server,
              username: proxyConfig.username,
              password: proxyConfig.password,
            },
            args: [
              '--disable-blink-features=AutomationControlled',
              '--no-sandbox',
              '--disable-setuid-sandbox',
              '--disable-dev-shm-usage',
              ...(isHeadless ? [] : ['--start-maximized', '--window-position=50,50']),
            ],
          });
          const fallbackContext = await managedBrowser.browser.newContext({
            viewport: { width: 1440, height: 900 },
            userAgent:
              'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
            timezoneId: 'America/New_York',
            locale: 'en-US',
          });
          page = await fallbackContext.newPage();
          attachResponseListener(page);
          preflight = await verifyProxyPreflight(page, countryCode);
          proxyOutcome = preflight.outcome;
        } catch (fallbackErr: any) {
          log.warn(`[AshbySubmit] ⚠️ Preflight country fallback re-acquisition error: ${fallbackErr.message}`);
        }
      } else {
        await sleep(1000, 2000);
        preflight = await verifyProxyPreflight(page, countryCode);
        proxyOutcome = preflight.outcome;
      }
    }
    const fallbackResult = await preflightFallback({
      page,
      preflight,
      shouldFallback: shouldAttemptApifyPreflightFallback(
        primaryIsMassive,
        process.env.APIFY_STRING,
        preflight
      ),
      releaseCurrent: async () => {
        if (page && !page.isClosed()) await page.close().catch(() => {});
        if (managedBrowser) await browserManager.releaseBrowser(managedBrowser.browserId).catch(() => {});
        managedBrowser = null;
        page = null;
      },
      acquireFallback: async () => {
        log.warn(`[AshbySubmit] Massive preflight failed for ${applicationId}; attempting one Apify preflight.`);
        const apifyProxyConfig = buildAshbyProxyConfig(profile, { provider: 'apify' });
        managedBrowser = await browserManager.acquireBrowser({
          headless: isHeadless,
          proxy: {
            server: apifyProxyConfig.server,
            username: apifyProxyConfig.username,
            password: apifyProxyConfig.password,
          },
          args: [
            '--disable-blink-features=AutomationControlled',
            '--no-sandbox',
            '--disable-setuid-sandbox',
            '--disable-dev-shm-usage',
            ...(isHeadless ? [] : ['--start-maximized', '--window-position=50,50']),
          ],
        });
        const apifyContext = await managedBrowser.browser.newContext({
          viewport: { width: 1440, height: 900 },
          userAgent:
            'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
          timezoneId: 'America/New_York',
          locale: 'en-US',
        });
        page = await apifyContext.newPage();
        attachResponseListener(page);
        return page;
      },
      verify: async (fallbackPage) => {
        const result = await verifyProxyPreflight(fallbackPage, countryCode);
        proxyOutcome = result.outcome;
        return result;
      },
      onFallbackError: (fallbackErr) => {
        log.warn(
          `[AshbySubmit] Apify preflight fallback failed for ${applicationId}: ${fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr)}`
        );
      },
    });
    page = fallbackResult.page as typeof page;
    preflight = fallbackResult.preflight;
    proxyOutcome = preflight.outcome;
    if (!preflight.success) {
      log.warn(`[AshbySubmit] ⚠️ Proxy preflight failed for ${applicationId}: ${preflight.error}`);
      throw new Error(`Ashby proxy preflight failed: ${preflight.error}`);
    }
    exitIpHash = preflight.exitIpHash;
    log.info(`[AshbySubmit] 🔒 Proxy preflight verified (exitIpHash: ${exitIpHash}, country: ${countryCode})`);

    const targetUrl = toAshbyApplicationUrl(application.job_url) || application.job_url;
    stage = 'NAVIGATION';
    log.info(`[AshbySubmit] Navigating to ${targetUrl}...`);
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });

    stage = 'DOM_SCAN';
    await waitForAshbyApplicationReady(page, 35000);
    await sleep(1500, 2500);

    // 3. Fill form fields
    stage = 'FORM_FILL';
    await throwIfAshbyChallenge(page, stage, proxyConfig);
    const fillResult = await fillAshbyForm(page, application.resolved_fields || [], resumeLocalPath);
    committedFieldCount = fillResult.filledCount;
    log.info(`[AshbySubmit] Form populated: ${fillResult.filledCount} fields filled.`);

    // 4. Scroll smoothly to bottom to allow Turnstile / Cloudflare challenges to settle
    await page.evaluate(() => window.scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' }));
    await sleep(2000, 3000);

    // 4.5 Pre-submit validation gate: verify all required fields are committed on the live DOM
    stage = 'PRE_SUBMIT';
    await throwIfAshbyChallenge(page, stage, proxyConfig);
    const requiredFieldPaths = (application.resolved_fields || [])
      .filter((f) => f.isRequired)
      .map((f) => f.fieldId || f.name)
      .filter((p): p is string => Boolean(p));

    let domVerification = await verifyRequiredFieldsCommitted(page, requiredFieldPaths);
    if (!domVerification.allCommitted) {
      log.info(
        `[AshbySubmit] 🤖 Pre-submit verification found ${domVerification.missingFields.length} uncommitted fields. Triggering real-time remediation...`
      );
      const missingLabels = domVerification.missingFields.map((path) => {
        const matchingField = (application.resolved_fields || []).find((f) => f.fieldId === path || f.name === path);
        return matchingField?.label || path;
      });

      try {
        const remediation = await remediateUncommittedFields(page, missingLabels, application, {
          resumeLocalPath,
        });
        if (remediation.remediatedCount > 0) {
          log.info(
            `[AshbySubmit] ✅ Real-time remediation committed ${remediation.remediatedCount} field(s).`
          );
          domVerification = await verifyRequiredFieldsCommitted(page, requiredFieldPaths);
        }
      } catch (remErr: any) {
        log.warn(`[AshbySubmit] Real-time remediation encountered an error: ${remErr.message}`);
      }
    }

    if (!domVerification.allCommitted) {
      log.warn(
        `[AshbySubmit] ⛔ Pre-submit validation failed for ${applicationId}. Missing required DOM fields: ${domVerification.missingFields.join(', ')}`
      );
      const preSubmitErr: any = new Error(
        `Pre-submit validation failed: Required field(s) uncommitted on DOM: ${domVerification.missingFields.join(', ')}`
      );
      preSubmitErr.stage = 'PRE_SUBMIT';
      preSubmitErr.classification = 'DATA_FAULT:MISSING_REQUIRED_FIELD';
      preSubmitErr.failureCategory = classifyRequiredFieldFailure(
        application.resolved_fields || [],
        domVerification.missingFields
      );
      throw preSubmitErr;
    }

    // 5. Submit application
    stage = 'SUBMIT_CLICK';
    const submitBtn = page
      .locator('.ashby-application-form-submit-button, button:has-text("Submit Application"), button[type="submit"]')
      .first();

    if ((await submitBtn.count()) === 0) {
      throw new Error('Submit button not found on Ashby form');
    }

    log.info('[AshbySubmit] Pre-submit token settlement dwell: allowing background anti-bot telemetry to passively establish trust...');
    await page.evaluate(() => window.scrollTo({ top: document.body.scrollHeight * 0.8, behavior: 'smooth' })).catch(() => {});
    await sleep(5000, 8000);
    await glideCursor(page, submitBtn, { click: false });
    await sleep(3000, 5000);

    log.info('[AshbySubmit] Clicking submit button with humanized cursor glide...');
    if (!targetAppId) throw new Error('Cannot submit without a persisted application id for crash recovery.');
    stage = 'SUBMIT_CLICK';
    await clickWithPersistedSubmissionIntent(
      () => (options.recordSubmissionIntentFn || recordSubmissionIntent)(targetAppId),
      async () => {
        submitClicked = true;
        await glideCursor(page, submitBtn, { click: true });
      },
      () => { submissionIntentAttempted = true; },
      (intentAt) => { submitClickedAt = intentAt; }
    );

    // 6. Wait for success signal with instant interactive challenge quarantine (3s grace window)
    // Reference: ashby_application_success.png
    // "Success: Your application was successfully submitted. We'll contact you if there are next steps."
    stage = 'WAIT_CONFIRMATION';
    const confirmed = await waitForSubmitConfirmation(page, {
      timeoutMs: 75000,
      graceWindowMs: 3000,
      pollIntervalMs: 1500,
      proxy: proxyConfig,
      onChallengeDetected: (c) => {
        challengeType = (c.challengeType as any) || 'unknown';
      },
    });

    const isConfirmed =
      confirmed ||
      (typeof submitResponseStatus === "number" && submitResponseStatus >= 200 && submitResponseStatus < 300);

    if (!isConfirmed) {
      throw new Error('Ashby application submit confirmation signal timed out after 45s');
    }
    if (!confirmed && isConfirmed) {
      log.info('[AshbySubmit] Submission response HTTP 200/201 confirmed despite DOM confirmation delay.');
    }

    stage = 'COMPLETED';
    log.info('[AshbySubmit] 🎉 Success signal confirmed!');
    await sleep(1000, 2000);

    // 7. Capture web proof screenshot
    const screenshotBuffer = await page.screenshot({ fullPage: true });
    const proofUrl = await uploadProof(applicationId, screenshotBuffer);
    const proofCapturedAt = new Date().toISOString();

    // 8. First write status 'EMAIL_PROOF_PENDING' to DB with web proof details
    if (targetAppId) {
      await statusUpdater(targetAppId, 'EMAIL_PROOF_PENDING', {
        proof_web_url: proofUrl,
        proof_captured_at: proofCapturedAt,
        submitted_at: submitClickedAt || new Date().toISOString(),
        error_details: {
          exitIpHash,
          countryCode,
          stage: 'COMPLETED',
          submitClickedAt,
          submitClicked: true,
        },
      });
    }

    // 9. Immediate email proof capture
    let finalStatus: ApplicationStatus = 'EMAIL_PROOF_PENDING';
    let proofEmailJson = null;
    try {
      const emailProofResult = await captureAndSaveEmailProof(
        {
          ...application,
          id: applicationId,
          ats: 'ashby',
          submitted_at: submitClickedAt || new Date().toISOString(),
        } as any,
        {
          updateStatusFn: statusUpdater,
        }
      );
      if (emailProofResult.matched && emailProofResult.proof) {
        finalStatus = 'APPLIED';
        proofEmailJson = emailProofResult.proof;
      }
    } catch (proofErr: any) {
      log.warn(`[AshbySubmit] Immediate email proof capture error: ${proofErr.message}`);
    }

    // 10. If unmatched, launch background poller
    if (finalStatus === 'EMAIL_PROOF_PENDING') {
      try {
        startEmailProofPolling({
          ...application,
          id: applicationId,
          ats: 'ashby',
          submitted_at: submitClickedAt || new Date().toISOString(),
          proof_web_url: proofUrl,
          company_name: application.company_name,
        } as any);
      } catch (pollErr: any) {
        log.warn(`[AshbySubmit] Failed to launch background email proof poller: ${pollErr.message}`);
      }
    }

    return {
      success: true,
      status: finalStatus,
      applicationId,
      proofWebUrl: proofUrl,
      proofEmailJson,
      proofCapturedAt,
      submitClickedAt,
      submitClicked: true,
      submissionIntentAttempted: true,
      hasEmailProof: Boolean(proofEmailJson),
      telemetry: {
        deployedCommit,
        stage: 'COMPLETED',
        exitIpHash,
        proxyRegion,
        committedFieldCount,
        challengeType,
        submitResponseStatus,
        capturedAt: new Date().toISOString(),
        submitClickedAt,
        submitClicked: true,
      },
    };
  } catch (err: any) {
    const errorMsg = err.message || String(err);
    if (err.stage) {
      stage = err.stage;
    }
    const classification = err.classification;
    const verificationReason = classification === 'EXTERNAL_POLICY:INTERACTIVE_CHALLENGE'
      ? 'INTERACTIVE_CHALLENGE'
      : classification === 'EXTERNAL_POLICY:WIDGET_ERROR'
        ? 'WIDGET_ERROR'
        : undefined;
    const verificationFailure: VerificationFailureDetails | undefined = verificationReason
      ? {
          reasonCode: verificationReason,
          ats: 'ashby',
          provider: err.challengeType || 'unknown',
          stage,
          capturedAt: new Date().toISOString(),
          submitClicked,
          submitClickedAt,
        }
      : undefined;
    const failureCategory = err.failureCategory
      || (verificationReason === 'INTERACTIVE_CHALLENGE' ? 'SUBMIT_INTERACTIVE_CHALLENGE' : undefined)
      || (stage === 'PREFLIGHT' && proxyOutcome && proxyOutcome !== 'success' ? 'PROXY_PREFLIGHT'
        : stage === 'DOM_SCAN' && /readiness timed out/i.test(errorMsg) ? 'NAVIGATION_READINESS'
        : undefined);
    if (err.challengeType) {
      challengeType = err.challengeType;
    }
    log.error(`[AshbySubmit] ❌ Submission failed for ${applicationId} at stage ${stage}: ${errorMsg}`);

    let failedProofUrl: string | null = null;
    if (page && !page.isClosed()) {
      try {
        const screenshotBuffer = await page.screenshot({ fullPage: true });
        failedProofUrl = await uploadFailedScreenshot(applicationId, screenshotBuffer);
        log.info(`[AshbySubmit] 📸 Failure screenshot captured and uploaded: ${failedProofUrl}`);
      } catch (screenshotErr: any) {
        log.warn(`[AshbySubmit] Failed to capture failure screenshot: ${screenshotErr.message}`);
      }
    }

    const telemetry: AshbySubmissionTelemetry = {
      deployedCommit,
      stage,
      exitIpHash,
      proxyRegion,
      committedFieldCount,
      challengeType,
      submitResponseStatus,
      errorMessage: errorMsg,
      capturedAt: new Date().toISOString(),
      submitClickedAt,
      submitClicked,
      proxyOutcome,
      failureCategory,
    };

    if (targetAppId) {
      await statusUpdater(targetAppId, submissionIntentAttempted ? 'APPLYING' : 'FAILED', {
        error_message: errorMsg,
        error_details: {
          ...telemetry,
          failureCategory,
          submitClickedAt,
          submitClicked,
          ...(verificationFailure ? { verificationFailure } : {}),
        },
        proof_failed_url: failedProofUrl,
        proof_failed_captured_at: failedProofUrl ? new Date().toISOString() : undefined,
      }).catch(() => {});
    }

    const retryAllowed = !submissionIntentAttempted && !submitClicked && isAshbySubmissionRetryAllowed({
      success: false,
      status: 'FAILED',
      applicationId,
      errorMessage: errorMsg,
      submitClicked,
      submitClickedAt,
      telemetry,
    });

    const isRetryable = retryAllowed;
    const retryReason = submitClicked
      ? null
      : (retryAllowed && /browser.*launch|launch.*browser/i.test(errorMsg) ? 'BROWSER_LAUNCH_FAILED' : null);

    if (isSupabaseConfigured()) {
      try {
        const metadata = capTelemetryMetadata(telemetry, 1024);
        const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
        const validAppId = application.id && idPattern.test(application.id) ? application.id : null;

        await getDbClient().from('gh_failure_diagnostics').insert({
          phase: 'SUBMIT',
          stage,
          category: failureCategory || classification || (stage === 'FORM_FILL' ? 'SUBMIT_FORM_FILL_ERROR' : stage === 'WAIT_CONFIRMATION' ? 'SUBMIT_CONFIRMATION_TIMEOUT' : 'SUBMIT_PLAYWRIGHT_NAVIGATE'),
          reason: errorMsg.slice(0, 500),
          error_name: err?.name ? String(err.name).slice(0, 80) : null,
          error_code: submitResponseStatus ? String(submitResponseStatus) : null,
          is_terminal: false,
          is_retryable: isRetryable,
          applywizz_id: application.applywizz_id || null,
          application_id: validAppId,
          job_url_ref: application.job_url ? application.job_url.slice(0, 300) : null,
          metadata,
        });
      } catch (diagErr: any) {
        log.warn(`[AshbySubmit] Failed to record failure diagnostics: ${diagErr.message}`);
      }
    }

    return {
      success: false,
      status: 'FAILED',
      applicationId,
      errorMessage: errorMsg,
      proofFailedUrl: failedProofUrl || undefined,
      submitClickedAt,
      submitClicked,
      submissionIntentAttempted,
      retryReason,
      verificationFailure,
      telemetry,
    };
  } finally {
    if (page && !page.isClosed()) {
      await page.close().catch(() => {});
    }
    if (context) {
      await context.close().catch(() => {});
    }
    if (managedBrowser) {
      await browserManager.releaseBrowser(managedBrowser.browserId).catch(() => {});
    }
    if (shouldCleanupResume && resumeLocalPath && fs.existsSync(resumeLocalPath)) {
      try {
        fs.unlinkSync(resumeLocalPath);
      } catch {}
    }
  }
}
