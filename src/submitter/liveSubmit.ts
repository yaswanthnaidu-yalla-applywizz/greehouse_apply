/**
 * @fileoverview Playwright Live Submission Engine with post-submit OTP detection (Phase V2-4).
 *
 * Executes automated Greenhouse form submission:
 * 1. Launches isolated Playwright browser context
 * 2. Populates form via formFiller.ts
 * 3. Clicks the submit button
 * 4. Inspects for OTP input fields (post-submit only)
 *    - If detected: transitions status to OTP_REQUIRED and registers paused session
 * 5. Runs multi-signal completion verification (Title / DOM tokens / URL)
 * 6. On confirmation: captures full-page web proof, uploads to Supabase Storage, sets status APPLIED
 * 7. On timeout / failure: captures error details, sets status FAILED
 */

import fs from 'fs';
import path from 'path';
import type { Browser, BrowserContext, Locator, Page } from 'playwright';
import { fillForm, formatInvalidFieldLog, type FormFillSummary, type FormFillerOptions } from './formFiller.js';
import { isS3Configured, headS3Object, uploadToS3Key, buildS3ObjectKey } from '../db/s3Storage.js';
import {
  captureWebProof,
  captureFailedScreenshot,
  captureJobFailedScreenshot,
  captureJobOtpScreenshot,
  captureJobOpenScreenshot,
  captureJobSubmittedScreenshot,
  captureAndSaveEmailProof,
} from './proofCapture.js';
import { emailProofPoller } from './emailProofPoller.js';
import { clickWithPersistedSubmissionIntent, recordSubmissionIntent } from '../db/applicationRecovery.js';
import { findEmbeddedGreenhouseApplicationUrl } from '../scanner/playwrightScanner.js';
import {
  activeSubmissions,
  PAUSED_SESSIONS,
  storePausedSession,
  resolvePausedSession,
  clearPausedSession,
  buildOtpPauseMetadata,
  registerSubmissionSession,
  closeSubmissionSession,
  verifySubmissionSignals,
  DEFAULT_SUBMISSION_CONFIRMATION_TIMEOUT_MS,
  OTP_SESSION_TTL_MS,
  type SubmissionSession,
  type ActiveSubmissionSession,
  type PausedSession,
} from './otpSession.js';

export {
  activeSubmissions,
  PAUSED_SESSIONS,
  storePausedSession,
  resolvePausedSession,
  clearPausedSession,
  buildOtpPauseMetadata,
  registerSubmissionSession,
  closeSubmissionSession,
  verifySubmissionSignals,
  DEFAULT_SUBMISSION_CONFIRMATION_TIMEOUT_MS,
  OTP_SESSION_TTL_MS,
  type SubmissionSession,
  type ActiveSubmissionSession,
  type PausedSession,
};
import {
  getApplication,
  updateStatus,
  upsertApplication,
  type ApplicationRow,
  type ApplicationStatus,
  type AshbySubmissionTelemetry,
  type EmailProofJson,
  type VerificationFailureDetails,
} from '../db/applications.js';
import { getProfile, updateResumeStoragePath } from '../db/profiles.js';
import { getDbClient, isSupabaseConfigured } from '../db/client.js';
import { uploadResume } from '../db/storage.js';
import { ApplyWizzClient } from '../candidate/applywizzClient.js';
import { otpResolutionService } from '../services/otpResolutionService.js';
import { createLogger } from '../utils/logger.js';
import { isSandboxTestMode } from '../config/sandboxTestMode.js';
import type { SubmissionRetryReason } from './submissionRetry.js';
import { classifyRequiredFieldFailure, emitFailureDiagnostic } from '../utils/failureDiagnostics.js';
import { captureFailureDiagnostics } from './domFailureCapture.js';
import { browserManager, type ManagedBrowser } from './browserManager.js';
import { validateGreenhouseSubmission } from './greenhouseValidation.js';
import { remediateUncommittedFields } from './realtimeRemediator.js';
import { solveCaptchaIfPresent, toCaptchaErrorDetails, isCaptchaSolverEnabled } from './captcha/captchaSolver.js';

const log = createLogger('Live Submit');
const RESUMES_BUCKET = 'resumes';

function applicationRequiresResume(application: ApplicationRow): boolean {
  return (application.resolved_fields || []).some((field: any) =>
    String(field?.type || '').toLowerCase() === 'file' ||
    /resume|curriculum vitae|\bcv\b/i.test(`${field?.fieldId || ''} ${field?.name || ''} ${field?.label || ''}`)
  );
}

async function isResumeStorageObjectAvailable(storagePath: string | null | undefined): Promise<boolean> {
  if (!storagePath) return false;
  const localPath = path.resolve(process.cwd(), 'resumes', path.basename(storagePath));
  const hasLocal = fs.existsSync(localPath) && fs.statSync(localPath).size > 100;

  if (isS3Configured()) {
    try {
      const rawName = path.basename(storagePath);
      const objectPath = rawName.replace(/[^\x20-\x7E]/g, '').trim() || rawName;
      const key = buildS3ObjectKey('gh_resumes', objectPath);
      if (await headS3Object(key)) return true;
      if (hasLocal) {
        log.info(`[Live Submit] 📄 Syncing local resume to S3: ${key}`);
        const fileBuffer = await fs.promises.readFile(localPath);
        if (await uploadToS3Key(key, fileBuffer, 'application/pdf')) return true;
      }
    } catch {
      // fall through
    }
    return hasLocal;
  }

  if (!isSupabaseConfigured()) {
    return hasLocal;
  }

  try {
    const rawName = path.basename(storagePath);
    const objectPath = rawName.replace(/[^\x20-\x7E]/g, '').trim() || rawName;
    const { data, error } = await getDbClient().storage.from(RESUMES_BUCKET).download(objectPath);
    if (!error && data && (await data.arrayBuffer()).byteLength > 100) {
      return true;
    }
    // If remote missing in bucket but local file exists in resumes/, sync it to Supabase
    if (hasLocal) {
      log.info(`[Live Submit] 📄 Syncing local resume to Supabase storage bucket: ${objectPath}`);
      const fileBuffer = await fs.promises.readFile(localPath);
      const { error: upErr } = await getDbClient().storage.from(RESUMES_BUCKET).upload(objectPath, fileBuffer, { upsert: true });
      if (!upErr) return true;
    }
    return false;
  } catch (err: any) {
    if (hasLocal) return true;
    log.warn(`[Live Submit] ⚠️ Resume storage probe failed: ${err.message}`);
    return false;
  }
}

async function ensureResumeAvailable(application: ApplicationRow): Promise<boolean> {
  if (!applicationRequiresResume(application)) return true;

  const maxAttempts = 3; // 1 initial attempt + 2 retries
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const profile = await getProfile(application.applywizz_id);
      if (await isResumeStorageObjectAvailable(profile?.resume_storage_path)) return true;

      const client = new ApplyWizzClient();
      const refreshed = await client.fetchCandidateProfile(application.applywizz_id, true);
      if (!refreshed.resumeUrl) {
        log.warn(`[Live Submit] ⚠️ Candidate ${application.applywizz_id} profile has no resumeUrl (attempt ${attempt}/${maxAttempts})`);
        if (attempt < maxAttempts) {
          await new Promise((r) => setTimeout(r, 2000));
          continue;
        }
        return false;
      }

      const localPath = await client.downloadResume(application.applywizz_id, refreshed.resumeUrl);
      if (!fs.existsSync(localPath) || fs.statSync(localPath).size <= 100) {
        log.warn(`[Live Submit] ⚠️ Downloaded resume empty/missing for ${application.applywizz_id} (attempt ${attempt}/${maxAttempts})`);
        if (attempt < maxAttempts) {
          await new Promise((r) => setTimeout(r, 2000));
          continue;
        }
        return false;
      }

      const storagePath = await uploadResume(application.applywizz_id, await fs.promises.readFile(localPath), 'application/pdf', {
        firstName: refreshed.firstName,
        lastName: refreshed.lastName,
        workExperience: refreshed.workExperience,
      });
      await updateResumeStoragePath(application.applywizz_id, storagePath);
      const available = await isResumeStorageObjectAvailable(storagePath);
      if (available) return true;
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 2000));
      }
    } catch (err: any) {
      log.warn(`[Live Submit] ⚠️ Resume preparation attempt ${attempt}/${maxAttempts} failed for ${application.applywizz_id}: ${err.message}`);
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
  }

  return false;
}

export interface LiveSubmitOptions extends FormFillerOptions {
  /** Launch in headless mode (default: true) */
  headless?: boolean;
  /** Navigation and form timeout in milliseconds (default: 30000) */
  timeoutMs?: number;
  /** Confirmation verification timeout in milliseconds (default: 75000) */
  confirmationTimeoutMs?: number;
  /** Target job posting URL */
  jobUrl?: string;
  recordSubmissionIntentFn?: (id: string) => Promise<string>;
}

export interface LiveSubmitResult {
  success: boolean;
  status: ApplicationStatus;
  applicationId: string;
  message?: string;
  proofWebUrl?: string;
  proofCapturedAt?: string;
  proofFailedUrl?: string;
  proofFailedCapturedAt?: string;
  hasEmailProof?: boolean;
  proofEmailJson?: EmailProofJson | null;
  requiresOtp?: boolean;
  errorMessage?: string;
  retryReason?: SubmissionRetryReason | null;
  summary?: FormFillSummary;
  submitClickedAt?: string | null;
  submitClicked?: boolean;
  submissionIntentAttempted?: boolean;
  verificationFailure?: VerificationFailureDetails;
  telemetry?: AshbySubmissionTelemetry;
}



const OTP_KEYWORD_PATTERN =
  /otp|verification|verify.?code|one.?time|passcode|\bpin\b|2fa|mfa|auth.?code|security.?code/i;

/** Attribute selectors for common OTP field naming patterns (selector and placeholder patterns). */
const OTP_ATTRIBUTE_SELECTORS = [
  'input[name*="otp" i]',
  'input[id*="otp" i]',
  'input[data-testid*="otp" i]',
  'input[name*="verification" i]',
  'input[id*="verification" i]',
  'input[name*="verify" i]',
  'input[id*="verify" i]',
  'input[name*="code" i]',
  'input[id*="code" i]',
  'input[name*="passcode" i]',
  'input[id*="passcode" i]',
  'input[name*="pin" i]',
  'input[id*="pin" i]',
  'input[placeholder*="otp" i]',
  'input[placeholder*="8-digit" i]',
  'input[placeholder*="digit" i]',
  'input[placeholder*="verification" i]',
  'input[placeholder*="verify" i]',
  'input[placeholder*="code" i]',
  'input[placeholder*="passcode" i]',
  'input[placeholder*="pin" i]',
  'input[placeholder*="one-time" i]',
  'input[placeholder*="enter code" i]',
  'input[placeholder*="security code" i]',
  'input[aria-label*="otp" i]',
  'input[aria-label*="verification" i]',
  'input[aria-label*="code" i]',
  'input[autocomplete="one-time-code"]',
];

export interface OTPFieldMetadata {
  name?: string;
  id?: string;
  placeholder?: string;
  type?: string;
  inputMode?: string;
  maxLength?: number;
  ariaLabel?: string;
  label?: string;
  autocomplete?: string;
  isNumericOnly?: boolean;
  matchReason?: string;
}

export interface OTPFieldDetection {
  found: boolean;
  selector?: string;
  metadata?: OTPFieldMetadata;
  multiBox?: boolean;
  boxCount?: number;
  boxSelectors?: string[];
}

function escapeAttr(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function escapeCssId(id: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(id);
  }
  return id.replace(/([ !"#$%&'()*+,.\/:;<=>?@[\\\]^`{|}~])/g, '\\$1');
}

function buildInputSelector(
  attrs: { id?: string | null; name?: string | null; placeholder?: string | null },
  fallbackSelector: string
): string {
  if (attrs.id) {
    return `#${escapeCssId(attrs.id)}`;
  }
  if (attrs.name) {
    return `input[name="${escapeAttr(attrs.name)}"]`;
  }
  if (attrs.placeholder) {
    return `input[placeholder="${escapeAttr(attrs.placeholder)}"]`;
  }
  return fallbackSelector;
}

async function readOtpFieldMetadata(
  loc: Locator,
  matchReason: string
): Promise<OTPFieldMetadata> {
  const name = (await loc.getAttribute('name')) || undefined;
  const id = (await loc.getAttribute('id')) || undefined;
  const placeholder = (await loc.getAttribute('placeholder')) || undefined;
  const type = ((await loc.getAttribute('type')) || 'text').toLowerCase();
  const inputMode = (await loc.getAttribute('inputmode')) || undefined;
  const maxLengthRaw = await loc.getAttribute('maxlength');
  const parsedMaxLength = maxLengthRaw ? Number.parseInt(maxLengthRaw, 10) : undefined;
  const maxLength =
    parsedMaxLength !== undefined && Number.isFinite(parsedMaxLength) && parsedMaxLength > 0
      ? parsedMaxLength
      : undefined;
  const ariaLabel = (await loc.getAttribute('aria-label')) || undefined;
  const autocomplete = (await loc.getAttribute('autocomplete')) || undefined;
  const pattern = (await loc.getAttribute('pattern')) || undefined;
  const isNumericOnly =
    type === 'tel' ||
    type === 'number' ||
    inputMode === 'numeric' ||
    pattern === '[0-9]*' ||
    pattern === '\\d*';

  return {
    name,
    id,
    placeholder,
    type,
    inputMode,
    maxLength,
    ariaLabel,
    autocomplete,
    isNumericOnly,
    matchReason,
  };
}

async function isVisibleInput(loc: Locator): Promise<boolean> {
  if ((await loc.count()) === 0) {
    return false;
  }
  return loc.isVisible().catch(() => false);
}

/**
 * Scans the page DOM for OTP / verification-code input fields (post-submit).
 * Uses Playwright locators only (no page.evaluate) to avoid tsx __name injection errors.
 */
export async function detectOTPField(page: Page): Promise<OTPFieldDetection> {
  // 1. Check for multiple separate OTP input boxes (e.g. 4 to 8 inputs: data-testid="otp", placeholder="digit", maxlength="1")
  const multiBoxSelectors = [
    'input[data-testid*="otp" i]',
    'input[placeholder*="digit" i]',
    'input[name*="otp" i]',
    'input[id*="otp" i]',
    'input[aria-label*="digit" i]',
    'input[maxlength="1"]',
  ];

  for (const pattern of multiBoxSelectors) {
    try {
      const locators = page.locator(pattern);
      const count = await locators.count();
      if (count >= 4 && count <= 10) {
        const boxSelectors: string[] = [];
        let allVisible = true;
        for (let i = 0; i < count; i++) {
          const box = locators.nth(i);
          if (await isVisibleInput(box)) {
            const id = await box.getAttribute('id');
            const name = await box.getAttribute('name');
            const placeholder = await box.getAttribute('placeholder');
            boxSelectors.push(
              buildInputSelector({ id, name, placeholder }, `${pattern}:nth-of-type(${i + 1})`)
            );
          } else {
            allVisible = false;
            break;
          }
        }

        if (allVisible && boxSelectors.length >= 4) {
          const firstBox = locators.first();
          const metadata = await readOtpFieldMetadata(
            firstBox,
            `multi-box match: ${count} inputs matching "${pattern}"`
          );
          return {
            found: true,
            selector: boxSelectors[0],
            multiBox: true,
            boxCount: boxSelectors.length,
            boxSelectors,
            metadata,
          };
        }
      }
    } catch {
      // Continue inspecting next multi-box pattern
    }
  }

  // 2. Check for single input matching OTP attribute selectors
  for (const selector of OTP_ATTRIBUTE_SELECTORS) {
    try {
      const loc = page.locator(selector).first();
      if (!(await isVisibleInput(loc))) {
        continue;
      }

      const metadata = await readOtpFieldMetadata(loc, `selector match: ${selector}`);
      const resolvedSelector = buildInputSelector(
        {
          id: metadata.id,
          name: metadata.name,
          placeholder: metadata.placeholder,
        },
        selector
      );

      return { found: true, selector: resolvedSelector, metadata, multiBox: false };
    } catch {
      // Try next selector
    }
  }

  const heuristicSelectors = [
    'input[autocomplete="one-time-code"]',
    'input[type="tel"]',
    'input[type="number"]',
    'input[inputmode="numeric"]',
    'input[type="text"]',
    'input:not([type])',
  ];

  for (const selector of heuristicSelectors) {
    try {
      const locators = page.locator(selector);
      const count = await locators.count();

      for (let i = 0; i < count; i++) {
        const loc = locators.nth(i);
        if (!(await isVisibleInput(loc))) {
          continue;
        }

        const metadata = await readOtpFieldMetadata(loc, `heuristic match: ${selector}`);
        const combined = `${metadata.name || ''} ${metadata.id || ''} ${metadata.placeholder || ''} ${metadata.ariaLabel || ''}`;

        let matchReason: string | undefined;
        if (OTP_KEYWORD_PATTERN.test(combined)) {
          matchReason = 'keyword match in name/id/placeholder';
        } else if (metadata.autocomplete === 'one-time-code') {
          matchReason = 'autocomplete=one-time-code';
        } else if (
          metadata.isNumericOnly &&
          metadata.maxLength !== undefined &&
          metadata.maxLength <= 8
        ) {
          matchReason = 'numeric-only input with OTP-length constraint';
        }

        if (!matchReason) {
          continue;
        }

        metadata.matchReason = matchReason;
        const resolvedSelector = buildInputSelector(
          {
            id: metadata.id,
            name: metadata.name,
            placeholder: metadata.placeholder,
          },
          selector
        );

        return { found: true, selector: resolvedSelector, metadata };
      }
    } catch {
      // Try next heuristic selector group
    }
  }

  return { found: false };
}

/**
 * Detects form filling and inline validation errors on the page after submission attempt.
 */
export async function detectFormFillingErrors(
  page: Page
): Promise<{ hasError: boolean; message?: string }> {
  try {
    // 1. Check for standard error message elements in DOM
    const errorSelectors = [
      '.field-error',
      '.field_error',
      '.field-with-errors',
      '.field__error-text',
      '.inline-error',
      '.errors',
      '.error-message',
      '[class*="error-message"]',
      '.flash-error',
      '.validation-error',
      '[aria-invalid="true"]',
      '[role="alert"]',
      '[aria-live="assertive"]',
      '[data-testid*="error" i]',
      '[class*="field-error" i]',
      'span.error:not(:empty)',
      'div.error:not(:empty)',
      'p.error:not(:empty)',
      'label.error:not(:empty)',
      '.field:has(.field__error-text)',
    ];

    for (const sel of errorSelectors) {
      const loc = page.locator(sel);
      const count = await loc.count().catch(() => 0);
      for (let i = 0; i < Math.min(count, 5); i++) {
        const el = loc.nth(i);
        const visible = await el.isVisible().catch(() => false);
        if (visible) {
          const text = (await el.innerText().catch(() => '')).trim();
          if (text && text.length > 0 && !/^\s*$/.test(text)) {
            return { hasError: true, message: `Validation error: "${text}"` };
          }
        }
      }
    }

    // 2. Check for HTML5 invalid form inputs that blocked submission.
    //    Include input:invalid, select:invalid, textarea:invalid, aria-invalid="true",
    //    and hidden backing inputs with class "requiredInput:invalid" (Greenhouse Remix comboboxes)
    const invalidInputs = page.locator(
      'input:invalid:not([aria-hidden="true"]:not(.requiredInput)):not([tabindex="-1"]:not(.requiredInput)), select:invalid, textarea:invalid, [aria-invalid="true"], input.requiredInput:invalid'
    );
    const invalidCount = await invalidInputs.count().catch(() => 0);
    if (invalidCount > 0) {
      const firstInvalid = invalidInputs.first();
      const info = await firstInvalid.evaluate((el: HTMLElement) => {
        const input = el as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
        const val = input.value || '';
        let labelText = '';
        if (input.id) {
          const l = document.querySelector(`label[for="${input.id}"]`);
          if (l) labelText = (l.textContent || '').trim();
        }
        if (!labelText) {
          const dataField = input.closest('[data-field-id]');
          const l = dataField?.querySelector('label');
          if (l) labelText = (l.textContent || '').trim();
        }
        if (!labelText) {
          const ariaLabelledBy = input.getAttribute('aria-labelledby');
          if (ariaLabelledBy) {
            const ariaEl = document.getElementById(ariaLabelledBy);
            if (ariaEl) labelText = (ariaEl.textContent || '').trim();
          }
        }
        if (!labelText) {
          const parentLabel = input.closest('label');
          if (parentLabel) labelText = (parentLabel.textContent || '').trim();
        }
        if (!labelText) {
          const container = input.closest('.field, .field-wrapper, [class*="field"], .question, tr, div');
          const l = container?.querySelector('label, [class*="label"], .field__label');
          if (l) labelText = (l.textContent || '').trim();
        }
        let optionsArr: string[] = [];
        if (input.tagName === 'SELECT') {
          optionsArr = Array.from((input as HTMLSelectElement).options).map(o => (o.text || '').trim()).filter(Boolean);
        }
        return {
          label: labelText || input.name || input.id || 'unlabeled',
          filled: val,
          options: optionsArr,
        };
      }).catch(() => null);

      const label = info?.label || 'unknown';
      const filled = info?.filled || '';
      const optionsArr = info?.options || [];
      const logMsg = formatInvalidFieldLog(label, filled, optionsArr);
      log.warn(logMsg);
      return { hasError: true, message: logMsg };
    }
  } catch {}

  return { hasError: false };
}





const OTP_VERIFY_SELECTORS = [
  'button[type="submit"]',
  'input[type="submit"]',
  'button:has-text("Verify")',
  'button:has-text("Submit")',
  'button:has-text("Confirm")',
  'button:has-text("Continue")',
  'button:has-text("Validate")',
  'button:has-text("Send")',
];

export interface SubmitOtpResult {
  success: boolean;
  status: ApplicationStatus;
  applicationId: string;
  proofUrl?: string;
  proofWebUrl?: string;
  proofCapturedAt?: string;
  proofFailedUrl?: string;
  proofFailedCapturedAt?: string;
  hasEmailProof?: boolean;
  errorMessage?: string;
}

/**
 * Fills a paused OTP prompt, submits verification, and completes the application if confirmed.
 * Supports alphanumeric codes and multiple separate digit/character boxes.
 */
export async function submitOtpToPausedSession(
  applicationId: string,
  otp: string,
  options: { timeoutMs?: number; confirmationTimeoutMs?: number; jobUrl?: string } = {}
): Promise<SubmitOtpResult> {
  const confirmationTimeoutMs =
    options.confirmationTimeoutMs ?? DEFAULT_SUBMISSION_CONFIRMATION_TIMEOUT_MS;
  const cleanOtp = (otp || '').trim();

  if (!cleanOtp) {
    throw new Error('OTP value is required.');
  }

  const resolved = resolvePausedSession(applicationId);
  if (!resolved) {
    throw new Error(`No paused session found for application '${applicationId}'.`);
  }

  const { session, canonicalKey } = resolved;
  const application = await getApplication(canonicalKey, options.jobUrl || session.jobUrl);
  if (!application) {
    throw new Error(`Application '${applicationId}' not found.`);
  }

  const { page } = session;

  let otpSelector = session.otpFieldSelector;
  let isMultiBox = session.multiBox || false;
  let boxSelectors = session.boxSelectors || [];

  if (!otpSelector) {
    const detected = await detectOTPField(page);
    if (!detected.found || !detected.selector) {
      if (page && !page.isClosed()) {
        const failed = await captureJobFailedScreenshot(page, application, 'otp_missing_field').catch(() => null);
        if (failed?.url) {
          log.info(`[Live Submit] 📸 OTP missing field failure screenshot URL: ${failed.url}`);
        }
      }
      throw new Error('OTP input field not found on paused session page.');
    }
    otpSelector = detected.selector;
    session.otpFieldSelector = otpSelector;
    session.otpDetectedAt = Date.now();
    session.requiresOtp = true;
    session.multiBox = detected.multiBox;
    session.boxCount = detected.boxCount;
    session.boxSelectors = detected.boxSelectors;
    isMultiBox = Boolean(detected.multiBox);
    boxSelectors = detected.boxSelectors || [];
  }

  log.info(`[Live Submit] 🔢 Submitting OTP for ${canonicalKey} (alphanumeric, multiBox=${isMultiBox})`);

  if (application.id) {
    try {
      await updateStatus(application.id, 'APPLYING');
    } catch (err: any) {
      log.warn(`[Live Submit] ⚠️ Could not set status APPLYING: ${err.message}`);
    }
  }

  try {
    if (isMultiBox && boxSelectors.length > 0) {
      const chars = cleanOtp.split('');
      log.info(
        `[Live Submit] 🔢 Multi-box OTP: filling ${chars.length} characters into ${boxSelectors.length} boxes...`
      );
      for (let i = 0; i < Math.min(chars.length, boxSelectors.length); i++) {
        const boxSel = boxSelectors[i];
        const box = page.locator(boxSel).first();
        await box.waitFor({ state: 'visible', timeout: 5000 });
        await box.fill(chars[i], { timeout: 5000 });
      }
    } else {
      const otpInput = page.locator(otpSelector).first();
      await otpInput.waitFor({ state: 'visible', timeout: 5000 });
      await otpInput.fill(cleanOtp, { timeout: 5000 });
    }

    let verifyClicked = false;
    for (const sel of OTP_VERIFY_SELECTORS) {
      const btn = page.locator(sel).first();
      if ((await btn.count()) > 0 && (await btn.isVisible())) {
        log.info(`[Live Submit] 🖱️ Clicking OTP verify button (${sel})...`);
        await btn.click({ timeout: 5000 });
        verifyClicked = true;
        break;
      }
    }

    if (!verifyClicked) {
      log.info('[Live Submit] ↩️ No OTP verify button found — pressing Enter on OTP field.');
      if (isMultiBox && boxSelectors.length > 0) {
        const lastBox = page.locator(boxSelectors[boxSelectors.length - 1]).first();
        await lastBox.press('Enter').catch(() => {});
      } else {
        const otpInput = page.locator(otpSelector).first();
        await otpInput.press('Enter').catch(() => {});
      }
    }

    log.info(`[Live Submit] ⏳ Waiting up to ${confirmationTimeoutMs / 1000}s for confirmation after OTP...`);
    const verification = await verifySubmissionSignals(page, confirmationTimeoutMs);

    if (verification.verified) {
      log.info(`[Live Submit] 🎉 OTP verification confirmed! Signal: ${verification.signal}`);

      const proofResult = await captureWebProof(page, application);
      session.screenshotCaptured = true;
      if (proofResult.proofWebUrl) {
        log.info(`[Live Submit] 📸 Success web proof screenshot URL: ${proofResult.proofWebUrl}`);
      }

      const targetAppId = application.id || canonicalKey;
      const submittedAt = new Date().toISOString();
      await updateStatus(targetAppId, 'EMAIL_PROOF_PENDING', {
        proof_web_url: proofResult.proofWebUrl,
        proof_captured_at: proofResult.proofCapturedAt,
        job_url: application.job_url,
      }).catch((err: any) => {
        log.warn(`[Live Submit] ⚠️ Could not set status EMAIL_PROOF_PENDING: ${err.message}`);
      });

      await closeSubmissionSession(canonicalKey);
      await clearPausedSession(canonicalKey);

      // Attempt immediate confirmation email verification (up to 15s)
      log.info(`[Live Submit] 📧 Checking for immediate confirmation email after OTP...`);
      const emailProof = await captureAndSaveEmailProof(application, {
        timeoutMs: 15000,
      }).catch(() => null);

      if (emailProof) {
        log.info(`[Live Submit] 🎉 Confirmation email verified immediately after OTP! Marking APPLIED.`);
        await updateStatus(targetAppId, 'APPLIED', {
          proof_web_url: proofResult.proofWebUrl,
          proof_captured_at: proofResult.proofCapturedAt,
          proof_email_json: emailProof,
          proof_email_captured_at: emailProof.received_at || new Date().toISOString(),
          email_proof_status: 'captured',
          job_url: application.job_url,
        }).catch((err: any) => {
          log.warn(`[Live Submit] ⚠️ Could not set status APPLIED: ${err.message}`);
        });

        return {
          success: true,
          status: 'APPLIED',
          applicationId: canonicalKey,
          proofUrl: proofResult.proofWebUrl,
          proofWebUrl: proofResult.proofWebUrl,
          proofCapturedAt: proofResult.proofCapturedAt,
          hasEmailProof: true,
        };
      }

      // Zero matches on immediate check: transition to EMAIL_PROOF_PENDING & start 30s background retry
      log.info(
        `[Live Submit] ⏳ Confirmation email not found immediately after OTP. Retrying in background every 30s for up to 10m (EMAIL_PROOF_PENDING)...`
      );
      const appForPoller: ApplicationRow = {
        ...application,
        id: targetAppId,
        submitted_at: submittedAt,
        proof_web_url: proofResult.proofWebUrl,
        proof_captured_at: proofResult.proofCapturedAt,
        status: 'EMAIL_PROOF_PENDING',
      };
      emailProofPoller.startPolling(appForPoller);

      return {
        success: true,
        status: 'EMAIL_PROOF_PENDING',
        applicationId: canonicalKey,
        proofUrl: proofResult.proofWebUrl,
        proofWebUrl: proofResult.proofWebUrl,
        proofCapturedAt: proofResult.proofCapturedAt,
      };
    }

    const isTimeout = /time.*out/i.test(verification.error || '');
    const errorMsg = isTimeout
      ? `Timeout: OTP confirmation timed out after ${confirmationTimeoutMs}ms.`
      : (verification.error || 'OTP submission verification failed.');

    if (isTimeout) {
      log.warn(`[Live Submit] ⏱️ Timeout: OTP verification timed out for application ${canonicalKey}`);
    } else {
      log.warn(`[Live Submit] ❌ OTP submission verification failed: ${errorMsg}`);
    }

    let failedProofUrl: string | undefined;
    let failedCapturedAt: string | undefined;
    // Capture failure screenshot on verification failure
    if (page && !page.isClosed()) {
      const failed = await captureFailedScreenshot(page, application).catch(() => null);
      if (failed?.url) {
        log.info(`[Live Submit] 📸 OTP verification failure screenshot URL: ${failed.url}`);
        failedProofUrl = failed.proofFailedUrl || failed.url;
        failedCapturedAt = failed.proofFailedCapturedAt || failed.capturedAt;
      }
    }

    // Critical: on verification failure or timeout, keep session paused for retry!
    if (application.id) {
      try {
        await updateStatus(application.id, 'OTP_REQUIRED', {
          error_message: errorMsg,
          proof_failed_url: failedProofUrl,
          proof_failed_captured_at: failedCapturedAt,
          job_url: application.job_url,
        });
      } catch (statusErr: unknown) {
        log.error(`[Live Submit] Failed to update application ${application.id} status to OTP_REQUIRED:`, statusErr instanceof Error ? statusErr.message : String(statusErr));
      }
    }

    return {
      success: false,
      status: 'FAILED',
      applicationId: canonicalKey,
      errorMessage: errorMsg,
      proofFailedUrl: failedProofUrl,
      proofFailedCapturedAt: failedCapturedAt,
    };
  } catch (err: any) {
    const isTimeout = /time.*out/i.test(err.message || '');
    const errorMsg = isTimeout
      ? 'Timeout: OTP was not filled in time.'
      : (err.message || 'Error occurred during OTP submission.');

    if (isTimeout) {
      log.warn(`[Live Submit] ⏱️ Timeout: OTP submission timed out for ${canonicalKey}`);
    } else {
      log.error(`[Live Submit] ❌ OTP submit error for ${canonicalKey}:`, err);
    }

    let errProofUrl: string | undefined;
    let errCapturedAt: string | undefined;
    if (page && !page.isClosed()) {
      const failed = await captureFailedScreenshot(page, application).catch(() => null);
      if (failed?.url) {
        log.info(`[Live Submit] 📸 OTP submit error failure screenshot URL: ${failed.url}`);
        errProofUrl = failed.proofFailedUrl || failed.url;
        errCapturedAt = failed.proofFailedCapturedAt || failed.capturedAt;
      }
    }

    if (application.id) {
      try {
        await updateStatus(application.id, 'OTP_REQUIRED', {
          error_message: errorMsg,
          proof_failed_url: errProofUrl,
          proof_failed_captured_at: errCapturedAt,
          job_url: application.job_url,
        });
      } catch (statusErr: unknown) {
        log.error(`[Live Submit] Failed to update application ${application.id} status to OTP_REQUIRED (secondary):`, statusErr instanceof Error ? statusErr.message : String(statusErr));
      }
    }

    return {
      success: false,
      status: 'FAILED',
      applicationId: canonicalKey,
      errorMessage: errorMsg,
      proofFailedUrl: errProofUrl,
      proofFailedCapturedAt: errCapturedAt,
    };
  }
}

export interface SubmissionPreflight {
  application: ApplicationRow;
  applicationId: string;
  targetUrl: string;
  isHeadless: boolean;
  timeoutMs: number;
  confirmationTimeoutMs: number;
}

/**
 * Validates and prepares application record, job URL, and environment parameters before browser launch.
 */
export async function prepareSubmissionPreflight(
  applicationOrId: string | ApplicationRow,
  options: LiveSubmitOptions = {}
): Promise<SubmissionPreflight> {
  const timeoutMs = options.timeoutMs ?? 30000;
  const confirmationTimeoutMs =
    options.confirmationTimeoutMs ?? DEFAULT_SUBMISSION_CONFIRMATION_TIMEOUT_MS;

  let application: ApplicationRow;
  if (typeof applicationOrId === 'string') {
    const fetched = await getApplication(applicationOrId, options.jobUrl);
    if (!fetched) {
      throw new Error(`Application record with ID '${applicationOrId}' not found.`);
    }
    application = fetched;
  } else {
    application = applicationOrId;
  }

  if (!application.id) {
    try {
      const upserted = await upsertApplication({
        applywizz_id: application.applywizz_id,
        job_url: application.job_url,
        company_name: application.company_name,
        job_title: application.job_title,
        resolved_fields: application.resolved_fields || [],
        status: application.status || 'READY_FOR_REVIEW',
      });
      application = { ...application, ...upserted };
    } catch (err: any) {
      log.warn(`[Live Submit] ⚠️ Could not upsert application record before submit: ${err.message}`);
    }
  }

  const applicationId = application.id || application.applywizz_id || 'live-submit-app';
  const targetUrl = application.job_url;

  if (!targetUrl) {
    throw new Error(`Application ${applicationId} has no job_url specified.`);
  }

  const isHeadless = process.env.RAILWAY_ENV === 'true' ? true : (options.headless ?? true);

  return {
    application,
    applicationId,
    targetUrl,
    isHeadless,
    timeoutMs,
    confirmationTimeoutMs,
  };
}

/**
 * Detects whether Greenhouse redirected away from the job application (e.g. ?error=true or to the company board root).
 */
export function isGreenhouseJobClosedUrl(currentUrl: string, targetJobUrl: string): boolean {
  if (!currentUrl || !targetJobUrl) return false;
  if (currentUrl.includes('error=true')) return true;
  if (targetJobUrl.includes('/jobs/') && !currentUrl.includes('/jobs/')) return true;
  return false;
}

/**
 * Dismisses OneTrust and common cookie consent overlays before button interactions.
 */
export async function dismissCookieBannersIfPresent(page: Page | null): Promise<void> {
  if (!page || page.isClosed()) return;
  try {
    const acceptBtn = page.locator('#onetrust-accept-btn-handler, button#accept-recommended-btn-handler, button:has-text("Accept All"), button:has-text("Accept Cookies"), #accept-cookies').first();
    if (await acceptBtn.isVisible({ timeout: 1000 }).catch(() => false)) {
      await acceptBtn.click({ timeout: 1500 }).catch(() => {});
      await page.waitForTimeout(300);
    }
    await page.evaluate(() => {
      const darkFilter = document.querySelector('.onetrust-pc-dark-filter');
      if (darkFilter) darkFilter.remove();
      const banner = document.querySelector('#onetrust-consent-sdk');
      if (banner) banner.remove();
    }).catch(() => {});
  } catch {
    // Non-fatal if banner is absent
  }
}

/**
 * Executes form population and required-field verification.
 */
export async function executeFormFill(
  page: Page,
  application: ApplicationRow,
  options: LiveSubmitOptions = {}
): Promise<{ fillSummary: FormFillSummary; freshApplication: ApplicationRow; unfilledRequiredLabels: string[] }> {
  try {
    const openResult = await captureJobOpenScreenshot(page, application);
    if (openResult.url) {
      log.info(`[Live Submit] 📸 Job open screenshot URL: ${openResult.url}`);
    }
  } catch (openErr: any) {
    log.warn(`[Live Submit] ⚠️ Could not capture job open screenshot: ${openErr.message}`);
  }

  let freshApplication = application;
  const targetId = application.id || application.applywizz_id || '';
  const fresh = await getApplication(targetId, options.jobUrl || application.job_url);
  if (fresh) {
    freshApplication = fresh;
  }

  const fillSummary = await fillForm(page, freshApplication, {
    minJitterMs: options.minJitterMs ?? 300,
    maxJitterMs: options.maxJitterMs ?? 800,
    timeoutMs: 5000,
  });

  const unfilledRequiredLabels = fillSummary.results
    .filter(
      (result) =>
        result.isRequired === true &&
        !result.domCommitted &&
        !result.success &&
        (!result.valuePopulated || result.source === 'unresolved')
    )
    .map((result) => result.label);

  return { fillSummary, freshApplication, unfilledRequiredLabels };
}

/**
 * Handles post-submission signals, OTP detection/pausing, and completion verification.
 */
export async function handlePostSubmitResponse(params: {
  page: Page;
  application: ApplicationRow;
  applicationId: string;
  targetUrl: string;
  preSubmitUrl: string;
  confirmationTimeoutMs: number;
  managedBrowser: ManagedBrowser | null;
  browser: Browser;
  context: BrowserContext;
  fillSummary?: FormFillSummary;
}): Promise<{
  result: LiveSubmitResult;
  keepSessionOpen: boolean;
  screenshotCaptured: boolean;
}> {
  const {
    page,
    application,
    applicationId,
    targetUrl,
    preSubmitUrl,
    confirmationTimeoutMs,
    managedBrowser,
    browser,
    context,
    fillSummary,
  } = params;

  let screenshotCaptured = false;

  const currentUrl = page.url();
  const urlChanged =
    currentUrl !== preSubmitUrl &&
    currentUrl.replace(/#.*$/, '') !== preSubmitUrl.replace(/#.*$/, '');

  const pageText = ((await page.textContent('body').catch(() => '')) || '').toLowerCase();

  const hasSuccessIndicators =
    urlChanged ||
    /confirmation|applied|submitted|jobs\/[a-z0-9_-]+\/applied/i.test(currentUrl) ||
    /thank you for applying|thanks for applying|your application has been submitted|application received|we have received your application|application submitted|track your application/i.test(
      pageText
    );

  if (hasSuccessIndicators) {
    log.info(
      `[Live Submit] 🚀 Submission responded successfully (urlChanged=${urlChanged}, url=${currentUrl}). Continuing to confirmation verification...`
    );
  } else {
    const postSubmitCaptcha = await solveCaptchaIfPresent({
      ats: 'greenhouse',
      page,
      allowPassive: true,
    });

    if (postSubmitCaptcha.status === 'solved') {
      log.info('[Live Submit] 🛡️ CAPTCHA solved after submit; waiting for the site callback.');
      await page.waitForTimeout(3000);
    } else if (
      postSubmitCaptcha.status !== 'not_present' &&
      !(postSubmitCaptcha.status === 'unsupported' && postSubmitCaptcha.reason === 'capsolver_disabled')
    ) {
      // Do not transition to CAPTCHA_REQUIRED here; submit intent is already recorded.
      log.warn(
        `[Live Submit] ⚠️ Post-submit CAPTCHA not solved (${postSubmitCaptcha.status}: ${'reason' in postSubmitCaptcha ? postSubmitCaptcha.reason : 'n/a'}).`
      );
      if (application.id) {
        await updateStatus(application.id, 'APPLYING', {
          error_details: {
            captcha: toCaptchaErrorDetails(postSubmitCaptcha, 'greenhouse'),
            stage: 'POST_SUBMIT_CHALLENGE',
          },
          job_url: application.job_url,
        }).catch(() => {});
      }
    }

    const otpField = await detectOTPField(page);
    if (otpField.found) {
      log.warn(
        `[Live Submit] 🔢 OTP input detected post-submit (${otpField.selector})` +
          `${otpField.metadata?.type ? ` [type=${otpField.metadata.type}]` : ''}` +
          `${otpField.metadata?.matchReason ? ` — ${otpField.metadata.matchReason}` : ''}`
      );

      await captureJobOtpScreenshot(page, application).catch(() => null);

      if (application.id) {
        try {
          await updateStatus(application.id, 'OTP_REQUIRED');
        } catch (err: any) {
          log.warn(`[Live Submit] ⚠️ Could not set status OTP_REQUIRED: ${err.message}`);
        }
      }

      const pausedAt = Date.now();
      const sessionKey = storePausedSession(application, {
        browser,
        page,
        context,
        browserId: managedBrowser?.browserId,
        otpFieldSelector: otpField.selector,
        applicationId,
        pausedAt,
        jobUrl: targetUrl,
        ...buildOtpPauseMetadata(otpField),
      });

      registerSubmissionSession({
        applicationId: sessionKey,
        browser,
        context,
        page,
        application,
        browserId: managedBrowser?.browserId,
        startedAt: pausedAt,
      });

      let companyEmail: string | null = null;
      try {
        const profile = await getProfile(application.applywizz_id);
        if (profile) {
          companyEmail = (profile.company_email || profile.email || '').trim() || null;
        }
      } catch (profErr: any) {
        log.warn(`[Live Submit] ⚠️ Could not fetch profile for company email: ${profErr.message}`);
      }

      if (companyEmail) {
        otpResolutionService.register({
          applicationId,
          email: companyEmail,
          submitClickedAt: pausedAt,
          sessionKey,
        });
      } else {
        log.warn(
          `[Live Submit] ⚠️ No company email found for application ${applicationId}; skipping OTP registration.`
        );
      }
      return {
        result: {
          success: false,
          status: 'OTP_REQUIRED',
          applicationId,
          requiresOtp: true,
          summary: fillSummary,
        },
        keepSessionOpen: true,
        screenshotCaptured,
      };
    }

    const fillError = await detectFormFillingErrors(page);
    if (fillError.hasError) {
      const fillErrMsg = `Form filling error: ${fillError.message}`;
      log.error(`[Live Submit] ❌ ${fillErrMsg} for application ${applicationId}`);
      await emitFailureDiagnostic({
        category: 'SUBMIT_FORM_FILL_ERROR',
        stage: 'form_filling',
        reason: fillErrMsg,
        isTerminal: false,
        isRetryable: true,
        applicationId: application.id || applicationId,
        jobUrl: targetUrl,
      });
      let failedProof: any = null;
      if (page && !page.isClosed()) {
        failedProof = await captureFailedScreenshot(page, application).catch(() => null);
        if (failedProof?.url) {
          log.info(`[Live Submit] 📸 Failure screenshot URL: ${failedProof.url}`);
        }
        screenshotCaptured = true;
      }
      if (application.id) {
        await updateStatus(application.id, 'FAILED', {
          error_message: fillErrMsg,
          proof_failed_url: failedProof?.proofFailedUrl || failedProof?.url,
          proof_failed_captured_at: failedProof?.proofFailedCapturedAt || failedProof?.capturedAt,
          job_url: application.job_url,
        }).catch(() => {});
      }
      return {
        result: {
          success: false,
          status: 'FAILED',
          applicationId,
          errorMessage: fillErrMsg,
          retryReason: /Required field validation failed/i.test(fillErrMsg)
            ? 'UNRESOLVED_REQUIRED_FIELD'
            : undefined,
          summary: fillSummary,
          proofFailedUrl: failedProof?.proofFailedUrl || failedProof?.url,
          proofFailedCapturedAt: failedProof?.proofFailedCapturedAt || failedProof?.capturedAt,
        },
        keepSessionOpen: false,
        screenshotCaptured,
      };
    }
  }

  log.info(
    `[Live Submit] ⏳ Waiting up to ${confirmationTimeoutMs / 1000}s for submission confirmation signals...`
  );
  const verification = await verifySubmissionSignals(page, confirmationTimeoutMs);

  if (verification.verified) {
    log.info(`[Live Submit] 🎉 Submission verified! Signal: ${verification.signal}`);

    let proofResult: { proofWebUrl?: string; proofCapturedAt?: string } = {};
    try {
      proofResult = await captureWebProof(page, application);
      screenshotCaptured = true;
    } catch (err: any) {
      log.warn(`[liveSubmit] Proof capture failed after submit — marking APPLIED anyway: ${err.message}`);
      await emitFailureDiagnostic({
        category: 'SUBMIT_PROOF_CAPTURE',
        stage: 'proof_capture',
        reason: `Web proof screenshot capture failed: ${err?.message || String(err)}`,
        error: err,
        applicationId: application.id || applicationId,
        applywizzId: application.applywizz_id,
        jobUrl: targetUrl,
        isTerminal: false,
        isRetryable: true,
      }).catch(() => {});
    }
    if (proofResult.proofWebUrl) {
      log.info(`[Live Submit] 📸 Success web proof screenshot URL: ${proofResult.proofWebUrl}`);
    }

    const submittedAt = new Date().toISOString();
    const targetAppId = application.id || applicationId;
    await updateStatus(targetAppId, 'EMAIL_PROOF_PENDING', {
      proof_web_url: proofResult.proofWebUrl,
      proof_captured_at: proofResult.proofCapturedAt,
      job_url: application.job_url,
    });

    log.info(`[Live Submit] 📧 Checking for immediate confirmation email matching company & apply time...`);
    const emailProof = await captureAndSaveEmailProof(application, {
      timeoutMs: 15000,
    }).catch(() => null);

    if (emailProof) {
      log.info(`[Live Submit] 🎉 Confirmation email verified immediately! Marking APPLIED.`);
      await updateStatus(targetAppId, 'APPLIED', {
        proof_web_url: proofResult.proofWebUrl,
        proof_captured_at: proofResult.proofCapturedAt,
        proof_email_json: emailProof,
        proof_email_captured_at: emailProof.received_at || new Date().toISOString(),
        email_proof_status: 'captured',
        job_url: application.job_url,
      });

      return {
        result: {
          success: true,
          status: 'APPLIED',
          applicationId,
          proofWebUrl: proofResult.proofWebUrl,
          proofCapturedAt: proofResult.proofCapturedAt,
          hasEmailProof: true,
          summary: fillSummary,
        },
        keepSessionOpen: false,
        screenshotCaptured,
      };
    }

    log.info(
      `[Live Submit] ⏳ Confirmation email not found immediately. Retrying in background every 30s for up to 10m (EMAIL_PROOF_PENDING)...`
    );
    const appForPoller: ApplicationRow = {
      ...application,
      id: targetAppId,
      submitted_at: submittedAt,
      proof_web_url: proofResult.proofWebUrl,
      proof_captured_at: proofResult.proofCapturedAt,
      status: 'EMAIL_PROOF_PENDING',
    };
    emailProofPoller.startPolling(appForPoller);

    return {
      result: {
        success: true,
        status: 'EMAIL_PROOF_PENDING',
        applicationId,
        proofWebUrl: proofResult.proofWebUrl,
        proofCapturedAt: proofResult.proofCapturedAt,
        summary: fillSummary,
      },
      keepSessionOpen: false,
      screenshotCaptured,
    };
  }

  const isServerError = (verification.error || '').startsWith('GREENHOUSE_SERVER_ERROR:');
  const isTimeout = !isServerError && /time.*out/i.test(verification.error || '');
  const isFormError = !isServerError && /form (filling|validation) error/i.test(verification.error || '');
  let errorMsg: string;

  if (isServerError) {
    const details = (verification.error || '').replace(/^GREENHOUSE_SERVER_ERROR:\s*/, '');
    errorMsg = `Greenhouse server error: ${details}`;
    log.error(`[Live Submit] ❌ ${errorMsg} for application ${applicationId}`);
  } else if (isFormError) {
    errorMsg = verification.error || 'Form filling error: Validation failed.';
    log.error(`[Live Submit] ❌ ${errorMsg} for application ${applicationId}`);
  } else if (isTimeout) {
    errorMsg = `Timeout: Submission verification timed out after ${confirmationTimeoutMs}ms.`;
    log.warn(`[Live Submit] ⏱️ Timeout: ${errorMsg} for application ${applicationId}`);
  } else {
    errorMsg = verification.error || 'Submission verification failed.';
    log.warn(`[Live Submit] ❌ Submission verification failed: ${errorMsg} for application ${applicationId}`);
  }

  await emitFailureDiagnostic({
    category: isServerError || isFormError
      ? 'SUBMIT_FORM_FILL_ERROR'
      : 'SUBMIT_CONFIRMATION_TIMEOUT',
    stage: 'submission_confirmation',
    reason: errorMsg,
    isTerminal: false,
    isRetryable: isServerError ? true : !isTimeout,
    applicationId: application.id || applicationId,
    jobUrl: targetUrl,
    metadata: { timeoutMs: confirmationTimeoutMs },
  });

  let failedProof: any = null;
  let errorDiagnostics: any = null;
  if (page && !page.isClosed()) {
    errorDiagnostics = await captureFailureDiagnostics(page).catch(() => null);
    if (!screenshotCaptured) {
      failedProof = await captureFailedScreenshot(page, application).catch(() => null);
      if (failedProof?.url) {
        log.info(`[Live Submit] 📸 Submission verification failure screenshot URL: ${failedProof.url}`);
      }
      screenshotCaptured = true;
    }
  }

  if (application.id) {
    await updateStatus(application.id, 'APPLYING', {
      error_message: errorMsg,
      error_details: errorDiagnostics,
      proof_failed_url: failedProof?.proofFailedUrl || failedProof?.url,
      proof_failed_captured_at: failedProof?.proofFailedCapturedAt || failedProof?.capturedAt,
      job_url: application.job_url,
    }).catch(() => {});
  }

  return {
    result: {
      success: false,
      status: 'FAILED',
      applicationId,
      submissionIntentAttempted: true,
      errorMessage: errorMsg,
      retryReason: isFormError && /Required field validation failed/i.test(errorMsg)
        ? 'UNRESOLVED_REQUIRED_FIELD'
        : undefined,
      summary: fillSummary,
      proofFailedUrl: failedProof?.proofFailedUrl || failedProof?.url,
      proofFailedCapturedAt: failedProof?.proofFailedCapturedAt || failedProof?.capturedAt,
    },
    keepSessionOpen: false,
    screenshotCaptured,
  };
}

/**
 * Ordered selectors for the Greenhouse application form submit button.
 * Prioritizes Greenhouse application forms (#submit_app, form#application_form)
 * and excludes generic page-level footer newsletter/search forms.
 */
export function getGreenhouseSubmitButtonSelectors(): string[] {
  return [
    '#submit_app',
    'form#application_form button[type="submit"]',
    'form#application_form input[type="submit"]',
    'form[action*="greenhouse"] button[type="submit"]',
    'form[action*="greenhouse"] input[type="submit"]',
    '#application_form button:has-text("Submit Application")',
    '#application_form input[value*="Submit"]',
    'button:has-text("Submit Application")',
    'button:has-text("Submit application")',
    'input[value="Submit Application"]',
    '#submit_application',
    'button[type="submit"]:not(footer button):not(form[id*="newsletter"] button):not(form[class*="newsletter"] button)',
    'input[type="submit"]:not(footer input):not(form[id*="newsletter"] input)',
    'button:has-text("Apply")',
  ];
}

/**
 * Determines whether a failure screenshot should be captured before closing the browser.
 * Never captures when a screenshot is already taken or for terminal non-failure states
 * such as SKIPPED, APPLIED, EMAIL_PROOF_PENDING, or OTP_REQUIRED.
 */
export function shouldCapturePreCloseFailureScreenshot(
  terminalStatus: string | null | undefined,
  screenshotAlreadyCaptured: boolean
): boolean {
  if (screenshotAlreadyCaptured) return false;
  if (
    terminalStatus === 'FILTERED_OUT' ||
    terminalStatus === 'SKIPPED' ||
    terminalStatus === 'APPLIED' ||
    terminalStatus === 'EMAIL_PROOF_PENDING' ||
    terminalStatus === 'OTP_REQUIRED'
  ) {
    return false;
  }
  return true;
}

/**
 * Runs a live automated submission for a candidate job application.
 *
 * @param applicationOrId - Application DB record or UUID string
 * @param options - Configuration overrides for browser and jitter
 * @returns Result with updated status and proof URL if successful
 */
export async function runLiveSubmit(
  applicationOrId: string | ApplicationRow,
  options: LiveSubmitOptions = {}
): Promise<LiveSubmitResult> {
  if (isSandboxTestMode()) {
    throw new Error('Live submissions are disabled in sandbox test mode.');
  }

  const preflight = await prepareSubmissionPreflight(applicationOrId, options);
  let { application } = preflight;
  const { applicationId, targetUrl, isHeadless, timeoutMs, confirmationTimeoutMs } = preflight;

  if (!(await ensureResumeAvailable(application))) {
    const errorMessage = 'Resume unavailable — could not fetch from ApplyWizz';
    await emitFailureDiagnostic({
      category: 'SUBMIT_RESUME_MISSING',
      stage: 'resume_preparation',
      reason: errorMessage,
      applicationId: application.id || applicationId,
      applywizzId: application.applywizz_id,
      jobUrl: targetUrl,
      isTerminal: true,
      isRetryable: false,
    }).catch(() => {});
    if (application.id) {
      await updateStatus(application.id, 'FAILED', {
        error_message: errorMessage,
        job_url: application.job_url,
      }).catch(() => {});
    }
    return {
      success: false,
      status: 'FAILED',
      applicationId,
      errorMessage,
    };
  }

  log.info(
    `[Live Submit] 🚀 Initiating live submission for ${application.applywizz_id} [${targetUrl}] (headless: ${isHeadless})...`
  );

  if (application.id) {
    try {
      await updateStatus(application.id, 'APPLYING');
    } catch (err: any) {
      log.warn(`[Live Submit] ⚠️ Could not set status APPLYING: ${err.message}`);
    }
  }

  let managedBrowser: ManagedBrowser | null = null;
  let browser: Browser | null = null;
  let context: BrowserContext | null = null;
  let page: Page | null = null;
  let fillSummary: FormFillSummary | undefined;
  let keepSessionOpen = false;
  let screenshotCaptured = false;
  let submissionIntentRecorded = false;
  let terminalStatus: 'APPLIED' | 'SKIPPED' | 'FILTERED_OUT' | 'OTP_REQUIRED' | 'EMAIL_PROOF_PENDING' | 'CAPTCHA_REQUIRED' | 'FAILED' | null = null;

  try {
    try {
      managedBrowser = await browserManager.acquireBrowser({
        headless: isHeadless,
        args: [
          '--disable-blink-features=AutomationControlled',
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-dev-shm-usage',
          '--disable-gpu',
        ],
      });
      browser = managedBrowser.browser;
    } catch (launchErr: any) {
      const launchErrMsg = `Browser launch failed: ${launchErr?.message || String(launchErr)}`;
      log.error(`[Live Submit] ❌ ${launchErrMsg}`);
      await emitFailureDiagnostic({
        category: 'SUBMIT_PLAYWRIGHT_LAUNCH',
        stage: 'browser_launch',
        reason: launchErrMsg,
        error: launchErr,
        isTerminal: false,
        isRetryable: true,
        applicationId: application.id || applicationId,
        jobUrl: targetUrl,
      });

      if (application.id) {
        await updateStatus(application.id, 'FAILED', {
          error_message: launchErrMsg,
          job_url: application.job_url,
        }).catch(() => {});
      }

      terminalStatus = 'FAILED';
      return {
        success: false,
        status: 'FAILED',
        applicationId,
        errorMessage: launchErrMsg,
        retryReason: 'BROWSER_LAUNCH_FAILED',
      };
    }

    context = await browserManager.createSterileContext(browser, {
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      viewport: { width: 1280, height: 900 },
    });

    page = await context.newPage();

    log.info(`[Live Submit] 🌐 Navigating to ${targetUrl}...`);
    await page.goto(targetUrl, {
      waitUntil: 'domcontentloaded',
      timeout: timeoutMs,
    });

    // Check if on a marketing overview page that links to a dedicated apply page (e.g. AlixPartners)
    try {
      const applyNowBtn = page.locator('#apply-btn, a[href*="apply-now"]').first();
      if ((await applyNowBtn.count().catch(() => 0)) > 0 && (await applyNowBtn.isVisible().catch(() => false))) {
        const href = await applyNowBtn.getAttribute('href').catch(() => null);
        if (href && !href.startsWith('#')) {
          const target = new URL(href, page.url()).toString();
          log.info(`[Live Submit] 🔀 Following "Apply now" link to application page: ${target}`);
          await page.goto(target, { waitUntil: 'domcontentloaded', timeout: timeoutMs }).catch(() => {});
          await page.waitForTimeout(2500);
        }
      }
    } catch {}

    // Company marketing pages often host the real Greenhouse form in an iframe.
    // Follow the embedded application URL so live submission interacts directly with the ATS DOM.
    let embeddedApplicationUrl: string | null = null;
    const iframeEl = await page
      .waitForSelector('iframe[src*="greenhouse"], iframe[src*="job_app"]', { timeout: 3000 })
      .catch(() => null);
    if (iframeEl) {
      const src = await iframeEl.getAttribute('src').catch(() => null);
      if (src && /greenhouse\.io/i.test(src) && /job_app/i.test(src)) {
        embeddedApplicationUrl = src;
      }
    }
    if (!embeddedApplicationUrl) {
      embeddedApplicationUrl = findEmbeddedGreenhouseApplicationUrl(page.frames().map((f) => f.url()));
    }
    if (embeddedApplicationUrl && embeddedApplicationUrl !== page.url()) {
      log.info(`[Live Submit] 🔀 Detected embedded Greenhouse application URL: ${embeddedApplicationUrl}. Navigating directly to ATS form...`);
      await page.goto(embeddedApplicationUrl, {
        waitUntil: 'domcontentloaded',
        timeout: timeoutMs,
      });
    }

    if (isGreenhouseJobClosedUrl(page.url(), targetUrl)) {
      const skipReason = 'JOB_CLOSED';
      const errorMsg = 'Job posting is closed or unlisted (redirected away from job board)';
      log.warn(`[Live Submit] 🛑 ${errorMsg} for ${targetUrl} -> current URL: ${page.url()}`);
      if (application.id) {
        await updateStatus(application.id, 'FILTERED_OUT', {
          error_message: errorMsg,
          error_details: { skipReason, stage: 'PREFLIGHT_NAVIGATE', finalUrl: page.url() },
          job_url: application.job_url,
        }).catch(() => {});
      }
      terminalStatus = 'FILTERED_OUT';
      return {
        success: false,
        status: 'FILTERED_OUT',
        applicationId,
        errorMessage: errorMsg,
      };
    }

    // Detect and attempt to solve any blocking Cloudflare Turnstile / anti-bot challenge on page load
    const turnstileFrame = page.locator(
      'iframe[title*="Cloudflare"]:has-text("Verify you are human"), iframe[src*="challenges.cloudflare.com"], div#challenge-stage'
    ).first();

    const preflightCaptcha = await solveCaptchaIfPresent({
      ats: 'greenhouse',
      page,
      allowPassive: true,
    });

    const legacyTurnstileVisible =
      (await turnstileFrame.count()) > 0 && (await turnstileFrame.isVisible().catch(() => false));

    if (preflightCaptcha.status === 'solved') {
      log.info('[Live Submit] 🛡️ CAPTCHA solved during preflight; continuing.');
    } else if (!isCaptchaSolverEnabled()) {
      // Preserve today's behavior when the solver is off or has no key.
      if (legacyTurnstileVisible) {
        const skipReason = 'cloudflare_turnstile';
        log.warn(`[Live Submit] 🛡️ Cloudflare Turnstile anti-bot challenge detected on ${targetUrl}. Marking SKIPPED.`);
        if (application.id) {
          await updateStatus(application.id, 'SKIPPED', {
            error_message: 'Skipped due to Cloudflare Turnstile challenge block on job page',
            error_details: { skipReason, stage: 'PREFLIGHT_CHALLENGE' },
            job_url: application.job_url,
          }).catch(() => {});
        }
        terminalStatus = 'SKIPPED';
        return {
          success: false,
          status: 'SKIPPED',
          applicationId,
          errorMessage: 'Skipped: Cloudflare Turnstile anti-bot challenge detected',
        };
      }
    } else if (
      preflightCaptcha.status === 'failed' ||
      preflightCaptcha.status === 'unsupported' ||
      legacyTurnstileVisible
    ) {
      const errorMessage = 'CAPTCHA_REQUIRED: preflight challenge could not be solved';
      const errorDetails = {
        captcha: toCaptchaErrorDetails(preflightCaptcha, 'greenhouse'),
        stage: 'PREFLIGHT_CHALLENGE',
      };
      const failedProof = await captureFailedScreenshot(page, application).catch(() => null);
      if (application.id) {
        await updateStatus(application.id, 'CAPTCHA_REQUIRED', {
          error_message: errorMessage,
          error_details: errorDetails,
          proof_failed_url: failedProof?.proofFailedUrl || failedProof?.url,
          proof_failed_captured_at: failedProof?.proofFailedCapturedAt || failedProof?.capturedAt,
          job_url: application.job_url,
        }).catch(() => {});
      }
      terminalStatus = 'CAPTCHA_REQUIRED';
      return {
        success: false,
        status: 'CAPTCHA_REQUIRED',
        applicationId,
        errorMessage,
        proofFailedUrl: failedProof?.proofFailedUrl || failedProof?.url,
        proofFailedCapturedAt: failedProof?.proofFailedCapturedAt || failedProof?.capturedAt,
      };
    }

    try {
      const fillResult = await executeFormFill(page, application, options);
      fillSummary = fillResult.fillSummary;
      application = fillResult.freshApplication;

      let submissionGate = await validateGreenhouseSubmission(page, application, fillSummary);

      // Real-time agentic remediation fallback: resolve and commit uncommitted required fields
      if (!submissionGate.ok || fillResult.unfilledRequiredLabels.length > 0) {
        const uncommittedLabels = Array.from(
          new Set([
            ...fillResult.unfilledRequiredLabels,
            ...(submissionGate.ok ? [] : submissionGate.failure.fields.map((field) => field.label)),
          ])
        ).filter(Boolean);

        if (uncommittedLabels.length > 0) {
          log.info(
            `[Live Submit] 🤖 Triggering real-time agentic remediation for ${uncommittedLabels.length} uncommitted fields...`
          );
          try {
            const remediation = await remediateUncommittedFields(page, uncommittedLabels, application);
            if (remediation.remediatedCount > 0) {
              log.info(
                `[Live Submit] ✅ Real-time remediation committed ${remediation.remediatedCount} field(s).`
              );
              for (const rf of remediation.remediatedFields) {
                const matchRes = fillSummary.results.find(
                  (r: any) => r.label === rf.label || r.fieldId === rf.fieldId
                );
                if (matchRes) {
                  matchRes.success = true;
                  matchRes.domCommitted = true;
                  matchRes.valuePopulated = rf.value;
                }
              }
              fillResult.unfilledRequiredLabels = fillResult.unfilledRequiredLabels.filter(
                (label) => !remediation.remediatedFields.some((rf) => rf.label === label)
              );
              submissionGate = await validateGreenhouseSubmission(page, application, fillSummary);
            }
          } catch (remErr: any) {
            log.warn(`[Live Submit] Real-time remediation encountered an error: ${remErr.message}`);
          }
        }
      }

      if (!submissionGate.ok) {
        const failureCategory = classifyRequiredFieldFailure(
          application.resolved_fields || [],
          submissionGate.failure.fields.map((field) => field.fieldId)
        );
        const requiredFieldsError = `Required fields not committed: ${submissionGate.failure.fields
          .map((field) => `${field.label} (${field.message})`)
          .join(', ')}`;
        log.error(`[Live Submit] ❌ ${requiredFieldsError} for application ${applicationId}`);
        await emitFailureDiagnostic({
          category: failureCategory,
          stage: 'form_validation',
          reason: requiredFieldsError,
          isTerminal: false,
          isRetryable: false,
          applicationId: application.id || applicationId,
          jobUrl: targetUrl,
          metadata: { failureCategory },
        });
        if (application.id) {
          await updateStatus(application.id, 'FAILED', {
            error_message: requiredFieldsError,
            error_details: { failureCategory },
            job_url: application.job_url,
          }).catch(() => {});
        }
        return {
          success: false,
          status: 'FAILED',
          applicationId,
          errorMessage: requiredFieldsError,
          retryReason: 'UNRESOLVED_REQUIRED_FIELD',
          summary: fillSummary,
        };
      }

      if (fillResult.unfilledRequiredLabels.length > 0) {
        const failedFieldIds = fillSummary.results
          .filter((result) => fillResult.unfilledRequiredLabels.includes(result.label))
          .map((result) => result.fieldId);
        const failureCategory = classifyRequiredFieldFailure(application.resolved_fields || [], failedFieldIds);
        const requiredFieldsError = `Required fields not filled: ${fillResult.unfilledRequiredLabels.join(', ')}`;
        log.error(`[Live Submit] ❌ ${requiredFieldsError} for application ${applicationId}`);
        await emitFailureDiagnostic({
          category: failureCategory,
          stage: 'form_validation',
          reason: requiredFieldsError,
          applicationId: application.id || applicationId,
          applywizzId: application.applywizz_id,
          jobUrl: targetUrl,
          isTerminal: false,
          isRetryable: true,
          metadata: { failureCategory },
        }).catch(() => {});
        if (application.id) {
          await updateStatus(application.id, 'FAILED', {
            error_message: requiredFieldsError,
            error_details: { failureCategory },
            job_url: application.job_url,
          }).catch(() => {});
        }
        return {
          success: false,
          status: 'FAILED',
          applicationId,
          errorMessage: requiredFieldsError,
          retryReason: 'UNRESOLVED_REQUIRED_FIELD',
          summary: fillSummary,
        };
      }
    } catch (fillErr: any) {
      const fillErrMsg = `Form filling error: ${fillErr.message || 'Failed to populate application fields.'}`;
      log.error(`[Live Submit] ❌ ${fillErrMsg} for application ${applicationId}`);
      let failedProof: any = null;
      if (page && !page.isClosed()) {
        failedProof = await captureFailedScreenshot(page, application).catch(() => null);
        if (failedProof?.url) {
          log.info(`[Live Submit] 📸 Failure screenshot URL: ${failedProof.url}`);
        }
        screenshotCaptured = true;
      }
      if (application.id) {
        await updateStatus(application.id, 'FAILED', {
          error_message: fillErrMsg,
          proof_failed_url: failedProof?.proofFailedUrl || failedProof?.url,
          proof_failed_captured_at: failedProof?.proofFailedCapturedAt || failedProof?.capturedAt,
          job_url: application.job_url,
        }).catch(() => {});
      }
      return {
        success: false,
        status: 'FAILED',
        applicationId,
        errorMessage: fillErrMsg,
        summary: fillSummary,
        proofFailedUrl: failedProof?.proofFailedUrl || failedProof?.url,
        proofFailedCapturedAt: failedProof?.proofFailedCapturedAt || failedProof?.capturedAt,
      };
    }

    const preClickCaptcha = await solveCaptchaIfPresent({
      ats: 'greenhouse',
      page,
      allowPassive: true,
    });

    if (
      preClickCaptcha.status === 'failed' ||
      (preClickCaptcha.status === 'unsupported' && preClickCaptcha.reason !== 'capsolver_disabled')
    ) {
      const errorMessage = 'CAPTCHA_REQUIRED: challenge blocked the submit click';
      const errorDetails = {
        captcha: toCaptchaErrorDetails(preClickCaptcha, 'greenhouse'),
        stage: 'PRE_SUBMIT_CLICK',
      };
      const failedProof = await captureFailedScreenshot(page, application).catch(() => null);
      if (application.id) {
        await updateStatus(application.id, 'CAPTCHA_REQUIRED', {
          error_message: errorMessage,
          error_details: errorDetails,
          proof_failed_url: failedProof?.proofFailedUrl || failedProof?.url,
          proof_failed_captured_at: failedProof?.proofFailedCapturedAt || failedProof?.capturedAt,
          job_url: application.job_url,
        }).catch(() => {});
      }
      terminalStatus = 'CAPTCHA_REQUIRED';
      return {
        success: false,
        status: 'CAPTCHA_REQUIRED',
        applicationId,
        errorMessage,
        proofFailedUrl: failedProof?.proofFailedUrl || failedProof?.url,
        proofFailedCapturedAt: failedProof?.proofFailedCapturedAt || failedProof?.capturedAt,
      };
    }

    const preSubmitUrl = page.url();

    const submitSelectors = getGreenhouseSubmitButtonSelectors();

    let submitClicked = false;
    for (const sel of submitSelectors) {
      const btn = page.locator(sel).first();
      if ((await btn.count()) > 0 && (await btn.isVisible())) {
        log.info(`[Live Submit] 🖱️ Clicking submit button (${sel})...`);
        await dismissCookieBannersIfPresent(page);
        if (!application.id) throw new Error('Cannot submit without a persisted application id for crash recovery.');
        await clickWithPersistedSubmissionIntent(
          () => (options.recordSubmissionIntentFn || recordSubmissionIntent)(application.id!),
          async () => {
            // A click timeout can happen after the ATS received the submit event.
            // Do not issue a second final-submit click when its outcome is uncertain.
            await btn.click({ timeout: 5000 });
          },
          () => { submissionIntentRecorded = true; }
        );
        submitClicked = true;
        break;
      }
    }

    if (!submitClicked) {
      const fillErrMsg = 'Form filling error: Submit button could not be located on the application form.';
      log.error(`[Live Submit] ❌ ${fillErrMsg} for application ${applicationId}`);
      await emitFailureDiagnostic({
        category: 'SUBMIT_FORM_FILL_ERROR',
        stage: 'submit_button_click',
        reason: fillErrMsg,
        isTerminal: false,
        isRetryable: true,
        applicationId: application.id || applicationId,
        jobUrl: targetUrl,
      });
      let failedProof: any = null;
      if (page && !page.isClosed()) {
        failedProof = await captureFailedScreenshot(page, application).catch(() => null);
        if (failedProof?.url) {
          log.info(`[Live Submit] 📸 Failure screenshot URL: ${failedProof.url}`);
        }
        screenshotCaptured = true;
      }
      if (application.id) {
        await updateStatus(application.id, 'FAILED', {
          error_message: fillErrMsg,
          proof_failed_url: failedProof?.proofFailedUrl || failedProof?.url,
          proof_failed_captured_at: failedProof?.proofFailedCapturedAt || failedProof?.capturedAt,
          job_url: application.job_url,
        }).catch(() => {});
      }
      return {
        success: false,
        status: 'FAILED',
        applicationId,
        errorMessage: fillErrMsg,
        summary: fillSummary,
        proofFailedUrl: failedProof?.proofFailedUrl || failedProof?.url,
        proofFailedCapturedAt: failedProof?.proofFailedCapturedAt || failedProof?.capturedAt,
      };
    }

    try {
      const submittedResult = await captureJobSubmittedScreenshot(page, application);
      if (submittedResult.url) {
        log.info(`[Live Submit] 📸 Job submitted screenshot URL: ${submittedResult.url}`);
      }
    } catch (subErr: any) {
      log.warn(`[Live Submit] ⚠️ Could not capture job submitted screenshot: ${subErr.message}`);
    }

    log.info('[Live Submit] ⏳ Waiting 2-3s for page response post-submit...');
    await page.waitForTimeout(2500);

    const postSubmit = await handlePostSubmitResponse({
      page,
      application,
      applicationId,
      targetUrl,
      preSubmitUrl,
      confirmationTimeoutMs,
      managedBrowser,
      browser,
      context,
      fillSummary,
    });

    keepSessionOpen = postSubmit.keepSessionOpen;
    screenshotCaptured = postSubmit.screenshotCaptured;
    terminalStatus = (postSubmit.result.status as any) || 'FAILED';
    return { ...postSubmit.result, submissionIntentAttempted: submissionIntentRecorded };
  } catch (err: any) {
    terminalStatus = 'FAILED';
    const isTimeout = /time.*out/i.test(err.message || '');
    const isFillError = /form filling error|fillSingleField|fillForm/i.test(err.message || '');
    let finalErrMsg = err.message || 'Submission execution failed.';

    if (isFillError) {
      finalErrMsg = `Form filling error: ${err.message}`;
      log.error(`[Live Submit] ❌ ${finalErrMsg} for application ${applicationId}`);
    } else if (isTimeout) {
      finalErrMsg = `Timeout: ${err.message}`;
      log.warn(`[Live Submit] ⏱️ Timeout: ${finalErrMsg} for application ${applicationId}`);
    } else {
      log.error(`[Live Submit] ❌ Submission execution error for application ${applicationId}: ${finalErrMsg}`);
    }

    await emitFailureDiagnostic({
      category: isFillError
        ? 'SUBMIT_FORM_FILL_ERROR'
        : isTimeout
          ? 'SUBMIT_PLAYWRIGHT_TIMEOUT'
          : 'SUBMIT_PLAYWRIGHT_NAVIGATE',
      stage: 'submission_execution',
      reason: finalErrMsg,
      error: err,
      isTerminal: false,
      isRetryable: true,
      applicationId: application.id || applicationId,
      jobUrl: targetUrl,
    });

    let failedProof: any = null;
    let errorDiagnostics: any = null;
    if (page && !page.isClosed()) {
      errorDiagnostics = await captureFailureDiagnostics(page).catch(() => null);
      if (!screenshotCaptured) {
        failedProof = await captureFailedScreenshot(page, application).catch(() => null);
        if (failedProof?.url) {
          log.info(`[Live Submit] 📸 Failure screenshot URL: ${failedProof.url}`);
        }
        screenshotCaptured = true;
      }
    }

    if (application.id) {
      try {
        await updateStatus(application.id, submissionIntentRecorded ? 'APPLYING' : 'FAILED', {
          error_message: finalErrMsg,
          error_details: errorDiagnostics,
          proof_failed_url: failedProof?.proofFailedUrl || failedProof?.url,
          proof_failed_captured_at: failedProof?.proofFailedCapturedAt || failedProof?.capturedAt,
          job_url: application.job_url,
        });
      } catch (statusErr: unknown) {
        log.error(`[Live Submit] Failed to persist terminal FAILED status for application ${application.id}:`, statusErr instanceof Error ? statusErr.message : String(statusErr));
      }
    }

    return {
      success: false,
      status: 'FAILED',
      applicationId,
      submissionIntentAttempted: submissionIntentRecorded,
      errorMessage: finalErrMsg,
      summary: fillSummary,
      proofFailedUrl: failedProof?.proofFailedUrl || failedProof?.url,
      proofFailedCapturedAt: failedProof?.proofFailedCapturedAt || failedProof?.capturedAt,
    };
  } finally {
    if (!keepSessionOpen) {
      if (page && !page.isClosed() && shouldCapturePreCloseFailureScreenshot(terminalStatus, screenshotCaptured)) {
        try {
          log.info(`[Live Submit] 📸 Capturing failure screenshot before closing browser for ${applicationId}...`);
          const failed = await captureFailedScreenshot(page, application);
          if (failed?.url) {
            log.info(`[Live Submit] 📸 Pre-close failure screenshot URL: ${failed.url}`);
            const targetAppId = application.id || application.applywizz_id;
            if (targetAppId) {
              const preCloseDiag = await captureFailureDiagnostics(page).catch(() => null);
              await updateStatus(targetAppId, submissionIntentRecorded ? 'APPLYING' : 'FAILED', {
                error_details: preCloseDiag,
                proof_failed_url: failed.proofFailedUrl || failed.url,
                proof_failed_captured_at: failed.proofFailedCapturedAt || failed.capturedAt,
                job_url: application.job_url,
              }).catch(() => {});
            }
          }
        } catch (preCloseErr: any) {
          log.warn(`[Live Submit] ⚠️ Pre-close screenshot failed: ${preCloseErr.message}`);
        }
      }
      if (page) await page.close().catch(() => {});
      if (context) await context.close().catch(() => {});
      if (managedBrowser) {
        await browserManager.releaseBrowser(managedBrowser.browserId).catch(() => {});
      } else if (browser) {
        await browser.close().catch(() => {});
      }
      log.info(`[Live Submit] 🏁 Closed browser context for application ${applicationId}.`);
    } else {
      log.debug(
        `[Live Submit] ⏸️ Browser context kept paused in memory for application ${applicationId}.`
      );
    }
  }
}

export default runLiveSubmit;
