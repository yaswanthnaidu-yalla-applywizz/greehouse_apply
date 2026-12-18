/**
 * @fileoverview Playwright Headless Scanner for Greenhouse Job Postings.
 *
 * Implements Branch 1 parallel DOM inspection across unique Greenhouse URLs, extracting
 * job titles, company names, standard and custom form inputs, select options, radio button groups,
 * and detecting expired / 404 job postings.
 *
 * Supports modern Remix-based Greenhouse job boards (via state extraction), classic Greenhouse
 * boards (`boards.greenhouse.io`), iframe embeds (`app.greenhouse.io/embed/job_app`), and custom domains.
 *
 * References:
 * - 02-trd.md (Section 3.2)
 * - 03-workflow.md (Step 2)
 * - 05-backend-schema.md (Section 1.2)
 */

import { chromium, type Browser, type Page } from 'playwright';
import { config } from '../config/env.js';
import {
  extractVisibleFormFields,
  captureFormControlMetadata,
  captureCascadeBaseline,
  restoreCascadeBaseline,
} from '../submitter/cascadeDetector.js';
import type {
  ScannedField,
  ScannedFieldType,
  ScannedJobTemplate,
} from '../types/index.js';
import { createLogger, haltWithDevAlert } from '../utils/logger.js';
import { isPipelineCompactLogging } from '../utils/pipelineLogging.js';
import { throwIfPipelineAborted } from '../orchestrator/pipelineAbort.js';
import { enrichMissingChoiceOptions } from './liveChoiceOptions.js';
import { emitFailureDiagnostic } from '../utils/failureDiagnostics.js';
import type { FailureDiagnosticInput } from '../types/failureDiagnostics.js';

const log = createLogger('Playwright Scanner');

function choiceCaptureReporter(compactLogs: boolean) {
  if (compactLogs) return undefined;
  return (field: ScannedField, reason: string) => {
    log.warn(`[Playwright Scanner] ⚠️ Choice capture note for "${field.name}" (${field.fieldId}): ${reason}`);
  };
}

/**
 * Configuration options for initializing the PlaywrightScanner.
 */
export interface PlaywrightScannerOptions {
  /**
   * Number of parallel browser workers.
   * @default config.WORKER_POOL_SIZE (4)
   */
  workerPoolSize?: number;

  /**
   * Navigation and interaction timeout in milliseconds.
   * @default config.PLAYWRIGHT_TIMEOUT (30000)
   */
  timeoutMs?: number;

  /**
   * Minimum randomized delay in milliseconds between consecutive navigations per worker.
   * @default config.SCANNER_JITTER_MIN_MS (3000)
   */
  minJitterMs?: number;

  /**
   * Maximum randomized delay in milliseconds between consecutive navigations per worker.
   * @default config.SCANNER_JITTER_MAX_MS (6000)
   */
  maxJitterMs?: number;

  /**
   * Whether to launch the browser in headless mode.
   * @default true
   */
  headless?: boolean;

  /**
   * Optional progress callback invoked as URLs finish scanning.
   */
  onJobScanned?: (job: ScannedJobTemplate, index: number, total: number) => void;

  /** Override diagnostic persistence when running behind an isolated boundary. */
  onFailureDiagnostic?: (input: FailureDiagnosticInput) => Promise<void>;

  /** Override process termination when a caller must surface scanner launch failures. */
  onFatal?: (module: string, message: string, error?: unknown) => never;
}

/**
 * Known phrase patterns indicating an expired, closed, or removed Greenhouse job posting.
 */
const EXPIRED_PATTERNS = [
  /no longer available/i,
  /position has been filled/i,
  /job (?:not found|is closed|has ended)/i,
  /application(?:s)? (?:are )?closed/i,
  /the job you are looking for is closed/i,
  /page you were looking for doesn't exist/i,
  /404 - not found/i,
  /this posting is no longer active/i,
];

/**
 * Checks if a page text indicates 0 jobs found on a listing/board page without an application form.
 */
export function isZeroJobsExpiredPage(pageText: string, hasForm: boolean): boolean {
  if (hasForm) return false;
  return /\b0\s+jobs?\b|there are no jobs? (that match|available|found|fit)|no open positions/i.test(pageText);
}

/**
 * Checks if a Greenhouse job page represents an external-redirect or informational-only posting
 * with no embedded application form or submit button (e.g., Merchants Fleet posting).
 */
export function isClosedJobNoEmbeddedForm(params: {
  hasEmbeddedForm: boolean;
  hasSubmitButton: boolean;
  pageText?: string;
}): boolean {
  const { hasEmbeddedForm, hasSubmitButton, pageText = '' } = params;
  if (hasEmbeddedForm || hasSubmitButton) return false;
  if (/apply on (?:our )?(?:external )?(?:portal|website|careers site)|redirect(?:ed)? to apply/i.test(pageText)) {
    return true;
  }
  return !hasEmbeddedForm && !hasSubmitButton;
}

/** Returns a direct Greenhouse application URL exposed by a marketing-page iframe. */
export function findEmbeddedGreenhouseApplicationUrl(frameUrls: string[]): string | null {
  for (const frameUrl of frameUrls) {
    if (!frameUrl) continue;
    try {
      const parsed = new URL(frameUrl);
      const hostname = parsed.hostname.toLowerCase();
      const isGreenhouseHost = hostname === 'greenhouse.io' || hostname.endsWith('.greenhouse.io');
      const isApplicationPath = /^\/(?:embed\/)?job_app(?:\/|$)/i.test(parsed.pathname);
      if ((parsed.protocol === 'https:' || parsed.protocol === 'http:') && isGreenhouseHost && isApplicationPath) {
        return parsed.toString();
      }
    } catch {
      // Ignore malformed frame URLs and continue scanning the page itself.
    }
  }
  return null;
}

/** Waits briefly for a delayed direct Greenhouse application iframe to attach. */
export async function waitForEmbeddedGreenhouseApplicationUrl(page: Page, timeoutMs: number): Promise<string | null> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const url = findEmbeddedGreenhouseApplicationUrl(page.frames().map((frame) => frame.url()));
    if (url) return url;

    const domSrc = await page.evaluate(() => {
      const el = document.querySelector('iframe[src*="greenhouse.io"], iframe[src*="job_app"]');
      return el ? el.getAttribute('src') : null;
    }).catch(() => null);

    if (domSrc && domSrc.startsWith('http')) {
      const match = findEmbeddedGreenhouseApplicationUrl([domSrc]);
      if (match) return match;
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) return null;
    await page.waitForTimeout(Math.min(150, remainingMs));
  }
}

const EMBEDDED_GREENHOUSE_FRAME_WAIT_MS = 6_000;

/**
 * Utility to generate a randomized delay within [min, max] range.
 *
 * @param minMs - Minimum delay in milliseconds.
 * @param maxMs - Maximum delay in milliseconds.
 * @returns Promise that resolves after the jitter period.
 */
function sleepRandomJitter(minMs: number, maxMs: number): Promise<void> {
  const delay = Math.floor(Math.random() * (maxMs - minMs + 1)) + minMs;
  return new Promise((resolve) => setTimeout(resolve, delay));
}

/**
 * Normalizes label text by trimming whitespace, stripping trailing asterisks,
 * and removing required/optional annotations.
 *
 * @param label - The raw label string from DOM.
 * @returns Sanitized human-readable label.
 */
function sanitizeLabelText(label: string): string {
  if (!label) return '';
  return label
    .replace(/\s*\*\s*$/, '')
    .replace(/\s*\((?:required|optional)\)\s*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Generates a normalized field identifier from label, name, or DOM id.
 *
 * @param name - Element HTML name attribute.
 * @param id - Element HTML id attribute.
 * @param label - Sanitized human-readable label.
 * @returns Normalized slug fieldId.
 */
function generateFieldId(name: string, id: string, label: string): string {
  const lowerName = (name || '').toLowerCase();
  const lowerId = (id || '').toLowerCase();
  const lowerLabel = (label || '').toLowerCase();
  const normalizeIdentifier = (value: string): string =>
    value
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '');
  const isMeaningfulIdentifier = (value: string): boolean =>
    value !== '' && !/^(custom_field|field|input|select|textarea|question)$/i.test(value);
  const normalizedName = normalizeIdentifier(name || '');
  const normalizedId = normalizeIdentifier(id || '');
  const normalizedIdentifier = isMeaningfulIdentifier(normalizedName)
    ? normalizedName
    : isMeaningfulIdentifier(normalizedId)
      ? normalizedId
      : '';

  if (normalizedIdentifier) return normalizedIdentifier;

  // Standard field mappings
  if (
    lowerName.includes('first_name') ||
    lowerName.includes('firstname') ||
    lowerName.includes('given_name') ||
    lowerId.includes('first_name') ||
    lowerId.includes('firstname') ||
    lowerLabel.includes('first name') ||
    lowerLabel.includes('firstname') ||
    lowerLabel.includes('given name')
  ) return 'first_name';

  if (
    lowerName.includes('last_name') ||
    lowerName.includes('lastname') ||
    lowerName.includes('family_name') ||
    lowerId.includes('last_name') ||
    lowerId.includes('lastname') ||
    lowerLabel.includes('last name') ||
    lowerLabel.includes('lastname') ||
    lowerLabel.includes('family name') ||
    lowerLabel.includes('surname')
  ) return 'last_name';

  if (lowerName.includes('email') || lowerId.includes('email') || lowerLabel.includes('email')) return 'email';
  if (lowerName.includes('phone') || lowerId.includes('phone') || lowerLabel.includes('phone') || lowerLabel.includes('mobile')) return 'phone';
  if (lowerName.includes('resume') || lowerId === 'resume' || lowerLabel.includes('resume')) return 'resume';
  if (lowerName.includes('cover_letter') || lowerId === 'cover_letter' || lowerLabel.includes('cover letter')) return 'cover_letter';
  if (lowerName.includes('linkedin') || lowerId.includes('linkedin') || lowerLabel.includes('linkedin')) return 'linkedin_url';
  if (lowerName.includes('website') || lowerId.includes('website') || lowerName.includes('portfolio') || lowerLabel.includes('website') || lowerLabel.includes('portfolio')) return 'website_url';
  if (lowerName.includes('country') || lowerId.includes('country') || lowerLabel.includes('country')) return 'country';
  if (lowerName.includes('location') || lowerId.includes('location') || lowerLabel.includes('location')) return 'location';

  // Slugify label if available
  if (label) {
    const slug = label
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 64);
    if (slug) return slug;
  }

  // Fallback to name or id
  const fallback = (name || id || 'custom_field')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');

  return fallback || 'custom_field';
}

async function markHiddenRequiredFields(page: Page, fields: ScannedField[]): Promise<ScannedField[]> {
  const hiddenRequiredFlags = await page.evaluate((fieldDescriptors) => {
    const hasHiddenRequiredInput = (element: Element): boolean => {
      const scopes: Element[] = [];
      const addScope = (scope: Element | null) => {
        if (scope && !scopes.includes(scope)) scopes.push(scope);
      };
      addScope(element.parentElement);
      addScope(element.closest('fieldset, .field, [class*="field"], .field-wrapper, .select-shell, tr, div'));

      return scopes.some((scope) => {
        const hiddenInputs = scope.querySelectorAll(
          'input[name^="required_"], input[class*="required"], input[id*="required"], input.hidden[value="true"], input[type="hidden"][value="true"]'
        );
        for (let i = 0; i < hiddenInputs.length; i++) {
          const val = ((hiddenInputs[i] as HTMLInputElement).value || '').trim().toLowerCase();
          if (val === '' || val === 'true' || val === '1' || val === 'required') {
            return true;
          }
        }
        return false;
      });
    };

    return fieldDescriptors.map((field) => {
      const escapedName = field.name ? CSS.escape(field.name) : '';
      const escapedId = field.fieldId ? CSS.escape(field.fieldId) : '';
      const element =
        (escapedName && document.querySelector(`input[name="${escapedName}"], select[name="${escapedName}"], textarea[name="${escapedName}"]`)) ||
        (field.name && document.getElementById(field.name)) ||
        (escapedId && document.querySelector(`#${escapedId}`));
      return element ? hasHiddenRequiredInput(element) : false;
    });
  }, fields.map((field) => ({ name: field.name, fieldId: field.fieldId })));

  return fields.map((field, index) => ({
    ...field,
    isRequired: field.isRequired || hiddenRequiredFlags[index],
  }));
}

export async function extractCustomDemographicSurveys(page: Page): Promise<ScannedField[]> {
  const customSurveyFields = await page.evaluate(() => {
    const containers = Array.from(
      document.querySelectorAll(
        'div[data-qa*="demographic"], div[data-qa*="survey"], div[class*="demographic" i], div[id*="demographic" i], fieldset[class*="demographic" i], fieldset[class*="eeoc" i], div.custom-eeoc, section[class*="demographic" i]'
      )
    );
    const scanned: Array<{
      name: string;
      label: string;
      type: string;
      isRequired: boolean;
      options?: string[];
    }> = [];

    for (const container of containers) {
      const fieldContainers = container.querySelectorAll('.field, [data-field-id], [class*="question"], [class*="form-group"]');
      const targetEls = fieldContainers.length > 0 ? Array.from(fieldContainers) : [container];

      for (const fc of targetEls) {
        const select = fc.querySelector('select');
        const radios = Array.from(fc.querySelectorAll('input[type="radio"]'));
        const labelEl = fc.querySelector('label, legend, [class*="label"]');
        const rawLabel = labelEl ? (labelEl.textContent || '').trim().replace(/\s*\*\s*$/, '') : '';
        const isReq =
          (labelEl && (labelEl.textContent || '').includes('*')) ||
          !!fc.querySelector('[class*="required"], [aria-required="true"], input[required], select[required]');

        if (select) {
          const name = select.name || select.id;
          if (!name) continue;
          const options = Array.from(select.options)
            .map((o) => o.text.trim())
            .filter((t) => t && !/^(select\.\.\.|select|choose|\s*)$/i.test(t));
          scanned.push({ name, label: rawLabel, type: 'select', isRequired: isReq, options });
        } else if (radios.length > 0) {
          const name = (radios[0] as HTMLInputElement).name;
          if (!name) continue;
          const options = radios
            .map((r) => {
              const lbl = r.closest('label') || document.querySelector(`label[for="${r.id}"]`);
              return lbl ? (lbl.textContent || '').trim() : (r as HTMLInputElement).value;
            })
            .filter(Boolean);
          scanned.push({ name, label: rawLabel, type: 'radio', isRequired: isReq, options });
        }
      }
    }
    return scanned;
  }).catch(() => []);

  return customSurveyFields.map((sf) => ({
    fieldId: generateFieldId(sf.name, '', sf.label),
    name: sf.name,
    type: sf.type as ScannedFieldType,
    label: sanitizeLabelText(sf.label) || sf.name,
    isRequired: sf.isRequired,
    options: sf.options && sf.options.length > 0 ? sf.options : undefined,
    ...(sf.options && sf.options.length > 0 ? { optionsComplete: true } : {}),
    metadata: {
      section: 'Demographics',
      selector: `select[name="${sf.name}"], input[name="${sf.name}"]`,
    },
  }));
}

/**
 * PlaywrightScanner manages a pool of headless Chromium workers to inspect
 * unique Greenhouse job postings and extract form structures.
 */
export class PlaywrightScanner {
  private readonly workerPoolSize: number;
  private readonly timeoutMs: number;
  private readonly minJitterMs: number;
  private readonly maxJitterMs: number;
  private readonly headless: boolean;
  private readonly onJobScanned?: (job: ScannedJobTemplate, index: number, total: number) => void;
  private readonly onFailureDiagnostic: (input: FailureDiagnosticInput) => Promise<void>;
  private readonly onFatal: (module: string, message: string, error?: unknown) => never;

  /**
   * Initializes the scanner with runtime options.
   *
   * @param options - Configuration overrides for worker pool, timeout, and jitter.
   */
  constructor(options: PlaywrightScannerOptions = {}) {
    this.workerPoolSize = options.workerPoolSize ?? config.WORKER_POOL_SIZE;
    this.timeoutMs = options.timeoutMs ?? config.PLAYWRIGHT_TIMEOUT;
    this.minJitterMs = options.minJitterMs ?? config.SCANNER_JITTER_MIN_MS;
    this.maxJitterMs = options.maxJitterMs ?? config.SCANNER_JITTER_MAX_MS;
    this.headless = process.env.RAILWAY_ENV === 'true' ? true : (options.headless ?? true);
    this.onJobScanned = options.onJobScanned;
    this.onFailureDiagnostic = options.onFailureDiagnostic ?? emitFailureDiagnostic;
    this.onFatal = options.onFatal ?? haltWithDevAlert;
  }

  /**
   * Scans an array of unique Greenhouse job URLs concurrently across the worker pool.
   *
   * @param urls - Array of unique canonical Greenhouse job URLs.
   * @returns Promise resolving to an array of ScannedJobTemplate objects.
   */
  public async scanUniqueUrls(urls: string[]): Promise<ScannedJobTemplate[]> {
    if (!urls || urls.length === 0) {
      log.info('[Playwright Scanner] ⚠️ No URLs provided for scanning.');
      return [];
    }

    const total = urls.length;
    if (!this.onJobScanned) log.info(
      `[Playwright Scanner] 🚀 Starting scan for ${total.toLocaleString()} unique URLs (workers: ${this.workerPoolSize}, timeout: ${this.timeoutMs}ms)`
    );

    const results: ScannedJobTemplate[] = new Array(total);
    let currentIndex = 0;
    let completedCount = 0;
    let activeJobs = 0;
    let expiredJobs = 0;
    let totalFields = 0;
    const scanStartedAt = Date.now();
    const compact = isPipelineCompactLogging();

    let browser: Browser | null = null;

    try {
      try {
        browser = await chromium.launch({
          headless: this.headless,
          args: [
            '--disable-blink-features=AutomationControlled',
            '--no-sandbox',
            '--disable-setuid-sandbox',
            '--disable-dev-shm-usage',
            '--disable-gpu',
          ],
        });
      } catch (launchErr: any) {
        await this.onFailureDiagnostic({
          category: 'SCAN_PLAYWRIGHT_LAUNCH',
          stage: 'browser_launch',
          reason: `Playwright browser launch failed: ${launchErr?.message || String(launchErr)}`,
          error: launchErr,
          isTerminal: true,
          isRetryable: false,
        }).catch(() => {});
        this.onFatal(
          'Scanner',
          'Playwright failed to launch — check RAILWAY_ENV and browser binary',
          launchErr
        );
      }

      const workerTasks: Promise<void>[] = [];
      const poolSize = Math.min(this.workerPoolSize, total);

      for (let workerId = 0; workerId < poolSize; workerId++) {
        const task = (async () => {
          if (!browser) return;
          const context = await browser.newContext({
            userAgent:
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
            viewport: { width: 1280, height: 800 },
          });

          try {
            while (true) {
              const jobIndex = currentIndex++;
              if (jobIndex >= total) {
                break;
              }

              const targetUrl = urls[jobIndex];
              throwIfPipelineAborted('Playwright scan');
              const page = await context.newPage();
              try {
                const template = await this.scanSingleUrl(targetUrl, page, compact);
                results[jobIndex] = template;
                completedCount++;
                if (template.isExpired) expiredJobs++;
                else activeJobs++;
                totalFields += template.fields?.length || 0;

                if (this.onJobScanned) {
                  this.onJobScanned(template, completedCount, total);
                }

                const isMilestone = completedCount === total || completedCount % 50 === 0;
                if (isMilestone && !this.onJobScanned) {
                  const elapsedSec = ((Date.now() - scanStartedAt) / 1000).toFixed(0);
                  log.info(
                    `[Playwright Scanner] Progress: ${completedCount}/${total} scanned (active: ${activeJobs}, expired: ${expiredJobs}, elapsed: ${elapsedSec}s)`
                  );
                }
              } finally {
                await Promise.race([
                  page.close(),
                  new Promise<void>((_, reject) =>
                    setTimeout(() => reject(new Error('page.close timed out after 5000ms')), 5000)
                  ),
                ]).catch((err) => {
                  log.error(
                    `[Playwright Scanner] worker=${workerId} page.close failed job=${jobIndex}`,
                    err
                  );
                });
              }

              // Check abort immediately after each URL completes
              throwIfPipelineAborted('Playwright scan');

              // Apply jitter before next URL on this worker
              if (jobIndex + 1 < total && this.maxJitterMs > 0) {
                await sleepRandomJitter(this.minJitterMs, this.maxJitterMs);
              }
            }
          } finally {
            await context.close().catch(() => {});
          }
        })();

        workerTasks.push(task);
      }

      await Promise.all(workerTasks);
    } finally {
      if (browser) {
        await Promise.race([browser.close(), new Promise(r => setTimeout(r, 5000))]).catch(() => {});
      }
    }

    const elapsedSec = ((Date.now() - scanStartedAt) / 1000).toFixed(1);
    if (!this.onJobScanned) log.info(
      `[Playwright Scanner] ✅ Scan complete: ${completedCount}/${total} URLs processed (active: ${activeJobs}, expired: ${expiredJobs}, total_fields: ${totalFields}, workers: ${Math.min(this.workerPoolSize, total)}, elapsed: ${elapsedSec}s)`
    );
    return results.filter(Boolean);
  }

  /**
   * Scans a single Greenhouse job URL using an existing Playwright Page.
   *
   * @param url - Canonical Greenhouse job URL.
   * @param page - Active Playwright Page instance.
   * @returns ScannedJobTemplate representing the parsed form structure or expired state.
   */
  public async scanSingleUrl(url: string, page: Page, compactLogs = isPipelineCompactLogging()): Promise<ScannedJobTemplate> {
    const scannedAt = new Date().toISOString();

    // Default template state
    const template: ScannedJobTemplate = {
      jobUrl: url,
      companyName: '',
      jobTitle: '',
      fields: [],
      scannedAt,
      isExpired: false,
    };

    try {
      const response = await page.goto(url, {
        waitUntil: 'domcontentloaded',
        timeout: this.timeoutMs,
      });

      // Check HTTP error status; for custom domains with gh_jid blocked by 403/429, fall back to direct Greenhouse embed URL
      const httpStatus = response ? response.status() : 200;
      if (httpStatus >= 400) {
        const parsedInput = new URL(url);
        const ghJid = parsedInput.searchParams.get('gh_jid');
        const isGhHost = parsedInput.hostname.toLowerCase().endsWith('greenhouse.io');
        if ((httpStatus === 403 || httpStatus === 429) && ghJid && !isGhHost) {
          const embedFallback = `https://boards.greenhouse.io/embed/job_app?token=${encodeURIComponent(ghJid)}`;
          const fbRes = await page.goto(embedFallback, {
            waitUntil: 'domcontentloaded',
            timeout: this.timeoutMs,
          }).catch(() => null);
          if (!fbRes || fbRes.status() >= 400) {
            template.isExpired = true;
            return template;
          }
        } else {
          template.isExpired = true;
          return template;
        }
      }

      // Some company marketing pages host the real Greenhouse form in an iframe.
      // Follow the embedded application URL so downstream extraction sees the ATS DOM.
      const currentEmbeddedUrl = findEmbeddedGreenhouseApplicationUrl(page.frames().map((frame) => frame.url()));
      const pageHostname = new URL(page.url()).hostname.toLowerCase();
      const isGreenhousePage = pageHostname === 'greenhouse.io' || pageHostname.endsWith('.greenhouse.io');
      
      let embeddedApplicationUrl = currentEmbeddedUrl;
      if (!embeddedApplicationUrl && !isGreenhousePage) {
        embeddedApplicationUrl = await waitForEmbeddedGreenhouseApplicationUrl(
          page,
          EMBEDDED_GREENHOUSE_FRAME_WAIT_MS
        );
      }

      if (embeddedApplicationUrl && embeddedApplicationUrl !== page.url()) {
        await page.goto(embeddedApplicationUrl, {
          waitUntil: 'domcontentloaded',
          timeout: this.timeoutMs,
        });
      }

      // Check if redirected to generic index page without job path
      const currentUrl = page.url();
      if (!currentUrl.includes('/jobs/') && !currentUrl.includes('/embed/job_app') && !currentUrl.includes('job_app')) {
        let formCheck = await page.$('form#application_form, form#app_form, form');
        if (!formCheck) {
          // Allow client-side React/Next.js hydration settling on custom career domains
          formCheck = await page.waitForSelector('form#application_form, form#app_form, form, iframe[src*="greenhouse"]', { timeout: 3500 }).catch(() => null);
        }
        if (!formCheck) {
          template.isExpired = true;
          return template;
        } else if (!isGreenhousePage) {
          // Re-check if an embedded Greenhouse iframe mounted during hydration
          const lateEmbeddedUrl = await waitForEmbeddedGreenhouseApplicationUrl(page, 2000);
          if (lateEmbeddedUrl && lateEmbeddedUrl !== page.url()) {
            await page.goto(lateEmbeddedUrl, {
              waitUntil: 'domcontentloaded',
              timeout: this.timeoutMs,
            });
          }
        }
      }

      // Extract text content for closed / expired keyword detection
      let pageText: string =
        (await page.evaluate<string>(`
          (() => {
            if (typeof window.__name === 'undefined') window.__name = function(fn) { return fn; };
            return document.body ? document.body.innerText : '';
          })()
        `)) || '';

      for (const pattern of EXPIRED_PATTERNS) {
        if (pattern.test(pageText) && !pageText.includes('Submit Application')) {
          template.isExpired = true;
          return template;
        }
      }

      // Some job pages render their application only after the visitor activates Apply.
      // Click only a visible, non-submit form-opening control, and only when no field is visible.
      const hasVisibleFields = await page.evaluate(() => Array.from(
        document.querySelectorAll('form input:not([type="hidden"]):not([type="submit"]), form select, form textarea'),
      ).some((field) => {
        const element = field as HTMLElement;
        return element.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) ?? element.offsetParent !== null;
      })).catch(() => true);
      if (!hasVisibleFields) {
        const candidates = page.locator('button, [role="button"], input[type="button"], a[href^="#"]');
        const candidateCount = await candidates.count();
        for (let index = 0; index < candidateCount; index++) {
          const candidate = candidates.nth(index);
          if (!await candidate.isVisible().catch(() => false)) continue;
          const details = await candidate.evaluate((element) => {
            const button = element instanceof HTMLButtonElement;
            const submitControl = button
              ? element.getAttribute('type')?.toLowerCase() === 'submit' || (!element.hasAttribute('type') && !!element.form)
              : element instanceof HTMLInputElement && element.type === 'submit';
            return {
              text: (element.textContent || (element as HTMLInputElement).value || element.getAttribute('aria-label') || '').trim(),
              submitControl,
            };
          }).catch(() => ({ text: '', submitControl: true }));
          if (details.submitControl || !/^(?:apply|apply now|apply for this job|apply for this position)$/i.test(details.text)) continue;
          await candidate.click({ timeout: 1500 }).catch(() => {});
          await page.waitForTimeout(300);
          break;
        }
      }

      pageText = await page.evaluate(() => document.body?.innerText || '').catch(() => pageText);
      for (const pattern of EXPIRED_PATTERNS) {
        if (pattern.test(pageText) && !pageText.includes('Submit Application')) {
          template.isExpired = true;
          return template;
        }
      }

      // Check for listing-page redirect with 0 jobs and no application form
      const formPresent = await page.$('form#application_form, form#app_form, form[id*="application" i], form[action*="applications"]').catch(() => null);
      const hasApplyAction = await page.evaluate(() => Array.from(
        document.querySelectorAll('button, [role="button"], input[type="button"], a[href^="#"]'),
      ).some((element) => {
        const control = element as HTMLElement;
        const text = (control.innerText || (control as HTMLInputElement).value || control.getAttribute('aria-label') || '').trim();
        const visible = control.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) ?? control.offsetParent !== null;
        const submitControl = control instanceof HTMLButtonElement &&
          (control.getAttribute('type')?.toLowerCase() === 'submit' || (!control.hasAttribute('type') && !!control.form));
        return visible && !submitControl && /^(?:apply|apply now|apply for this job|apply for this position)$/i.test(text);
      })).catch(() => false);
      const applicationSurfacePresent = !!formPresent || hasApplyAction;
      if (isZeroJobsExpiredPage(pageText, applicationSurfacePresent)) {
        template.isExpired = true;
        return template;
      }

      // Check for closed job / external link without embedded form or submit button
      const submitBtnPresent = await page.$(
        'button[type="submit"], input[type="submit"], #submit_app, button:has-text("Submit Application")'
      ).catch(() => null);
      if (isClosedJobNoEmbeddedForm({ hasEmbeddedForm: applicationSurfacePresent, hasSubmitButton: !!submitBtnPresent, pageText })) {
        template.isExpired = true;
        return template;
      }

      // Strategy 1: Modern Remix/React State Extraction (Authoritative for job-boards.greenhouse.io)
      const remixState: any = await page.evaluate(`
        (() => {
          if (typeof window.__name === 'undefined') window.__name = function(fn) { return fn; };
          var ctx = window.__remixContext;
          if (!ctx || !ctx.state || !ctx.state.loaderData) return null;
          var loaderData = ctx.state.loaderData;
          for (var k in loaderData) {
            if (loaderData[k] && loaderData[k].jobPost) {
              return loaderData[k].jobPost;
            }
          }
          return null;
        })()
      `);

      if (remixState) {
        template.jobTitle = remixState.title || '';
        template.companyName = remixState.company_name || remixState.organization_name || '';

        const loc = remixState.job_post_location || (typeof remixState.location === 'string' ? remixState.location : remixState.location?.name);
        if (loc) {
          template.jobPostingLocation = loc;
          template.jobPostingFacts = {
            location: loc,
            locations: [loc],
            raw: {
              job_post_location: remixState.job_post_location,
              location: remixState.location,
            },
          };
        }

        const fields: ScannedField[] = [];

        // 1. Standard & Custom Questions
        if (Array.isArray(remixState.questions)) {
          for (const q of remixState.questions) {
            const rawLabel = q.label || '';
            const isReq = !!q.required;

            for (const f of q.fields || []) {
              const name = f.name || '';
              // Avoid duplicate resume_text / cover_letter_text when file upload exists
              if (name.endsWith('_text') && fields.some((existing) => existing.name === name.replace('_text', ''))) {
                continue;
              }

              let fieldType: ScannedFieldType = 'text';
              let options: string[] | undefined;

              if (f.type === 'input_file' || f.type === 'file') {
                fieldType = 'file';
              } else if (f.type === 'textarea') {
                fieldType = 'textarea';
              } else if (
                f.type === 'multi_value_single_select' ||
                f.type === 'single_select' ||
                f.type === 'select' ||
                f.type === 'multi_value_multi_select'
              ) {
                fieldType = 'select';
                if (Array.isArray(f.values)) {
                  options = f.values.map((v: any) => (typeof v === 'string' ? v : v.label || String(v.value))).filter(Boolean);
                }
              } else if (f.type === 'radio') {
                fieldType = 'radio';
                if (Array.isArray(f.values)) {
                  options = f.values.map((v: any) => (typeof v === 'string' ? v : v.label || String(v.value))).filter(Boolean);
                }
              } else if (f.type === 'checkbox') {
                fieldType = 'checkbox';
              } else if (
                (name === 'candidate_location' || name === 'location' || name === 'job_application_location' || /^job_application\[.*location.*\]$/i.test(name)) ||
                (/^(candidate\s*location|location\s*\(city\)|current\s*location|city,\s*state)$/i.test(rawLabel.trim()))
              ) {
                fieldType = 'location_autocomplete';
              }

              const fieldId = generateFieldId(name, '', rawLabel);
              fields.push({
                fieldId,
                name,
                type: fieldType,
                label: sanitizeLabelText(rawLabel) || fieldId,
                isRequired: isReq,
                options,
                ...(options && options.length > 0 ? { optionsComplete: true } : {}),
                metadata: {
                  selector: `#${name.replace(/([\[\]#.:(),"'\\/])/g, '\\$1')}`,
                },
              });
            }
          }
        }

        // 2. Demographic / EEOC Sections
        if (Array.isArray(remixState.eeoc_sections)) {
          for (const section of remixState.eeoc_sections) {
            const sectionName = section.title || 'Voluntary Self-Identification';
            if (Array.isArray(section.questions)) {
              for (const q of section.questions) {
                const rawLabel = q.label || '';
                const isReq = !!q.required;

                for (const f of q.fields || []) {
                  const name = f.name || '';
                  let fieldType: ScannedFieldType = 'select';
                  let options: string[] | undefined;

                  if (Array.isArray(f.values)) {
                    options = f.values.map((v: any) => (typeof v === 'string' ? v : v.label || String(v.value))).filter(Boolean);
                  }

                  const fieldId = generateFieldId(name, '', rawLabel);
                  fields.push({
                    fieldId,
                    name,
                    type: fieldType,
                    label: sanitizeLabelText(rawLabel) || fieldId,
                    isRequired: isReq,
                    options,
                    ...(options && options.length > 0 ? { optionsComplete: true } : {}),
                    metadata: {
                      section: sectionName,
                      selector: `#${name}`,
                    },
                  });
                }
              }
            }
          }
        }

        const customSurveys = await extractCustomDemographicSurveys(page);
        for (const cs of customSurveys) {
          if (!fields.some((existing) => existing.name === cs.name || existing.fieldId === cs.fieldId)) {
            fields.push(cs);
          }
        }

        if (fields.length > 0) {
          const fieldsWithMetadata = await captureFormControlMetadata(page, fields);
          const fieldsWithRequiredState = await markHiddenRequiredFields(page, fieldsWithMetadata);
          const fieldsWithCascades = await this.exploreCascadingFields(page, fieldsWithRequiredState, compactLogs);
          template.fields = await enrichMissingChoiceOptions(
            page,
            fieldsWithCascades,
            choiceCaptureReporter(compactLogs),
          );
          return template;
        }
      }

      // Strategy 2: Deep DOM Inspection (Authoritative for boards.greenhouse.io, embed iframes, custom boards)
      const pageMeta: any = await page.evaluate(`
        (() => {
          if (typeof window.__name === 'undefined') window.__name = function(fn) { return fn; };
          var titleTag = document.title || '';
          var h1El = document.querySelector('h1.app-title, h1[data-testid="job-title"], h1, .job-title');
          var h1Text = h1El && h1El.textContent ? h1El.textContent.trim() : '';

          var compEl = document.querySelector('.company-name, [data-testid="company-name"], [class*="companyName"], [class*="company_name"], .app-title span');
          var companyElText = compEl && compEl.textContent ? compEl.textContent.trim() : '';

          var ogTitleMeta = document.querySelector('meta[property="og:title"], meta[name="og:title"]');
          var ogTitle = ogTitleMeta ? ogTitleMeta.getAttribute('content') || '' : '';

          var ogSiteMeta = document.querySelector('meta[property="og:site_name"], meta[name="og:site_name"]');
          var ogSiteName = ogSiteMeta ? ogSiteMeta.getAttribute('content') || '' : '';

          return {
            titleTag: titleTag,
            h1Text: h1Text,
            companyElText: companyElText,
            ogTitle: ogTitle,
            ogSiteName: ogSiteName
          };
        })()
      `);

      if (!template.jobTitle) {
        template.jobTitle = pageMeta.h1Text || pageMeta.ogTitle;
        if (!template.jobTitle && pageMeta.titleTag) {
          const match = pageMeta.titleTag.match(/(?:Job Application for\s+)?(.+?)(?:\s+at\s+|$)/i);
          if (match && match[1]) {
            template.jobTitle = match[1].trim();
          } else {
            template.jobTitle = pageMeta.titleTag.split(' - ')[0].trim();
          }
        }
      }

      if (!template.companyName) {
        template.companyName = pageMeta.companyElText || pageMeta.ogSiteName;
        if (!template.companyName && pageMeta.titleTag) {
          const match = pageMeta.titleTag.match(/\sat\s+(.+)$/i);
          if (match && match[1]) {
            template.companyName = match[1].replace(/\s*-\s*Greenhouse$/i, '').trim();
          }
        }
      }

      if (!template.companyName) {
        try {
          const parsed = new URL(url);
          const segments = parsed.pathname.split('/').filter(Boolean);
          if (parsed.hostname.includes('job-boards.greenhouse.io') || parsed.hostname.includes('boards.greenhouse.io')) {
            if (segments.length > 0 && segments[0] !== 'embed') {
              template.companyName = segments[0].charAt(0).toUpperCase() + segments[0].slice(1);
            }
          }
        } catch {}
      }

      // Strategy 2: Deep DOM Inspection (Authoritative for boards.greenhouse.io, embed iframes, custom boards)
      const domFields = await extractVisibleFormFields(page);

      if (domFields.length > 0) {
        const fieldsWithCascades = await this.exploreCascadingFields(page, domFields, compactLogs);
        template.fields = await enrichMissingChoiceOptions(
          page,
          fieldsWithCascades,
          choiceCaptureReporter(compactLogs),
        );
      } else {
        template.isExpired = true;
      }

      return template;
    } catch (error: any) {
      if (!compactLogs) {
        log.warn(`[Playwright Scanner] ⚠️ Error scanning ${url}: ${error.message}`);
      }
      const isTimeout = /time.*out/i.test(error?.message || '');
      const isNav = /net::|navigation|resolve|dns|load/i.test(error?.message || '');
      const category = isTimeout
        ? 'SCAN_PLAYWRIGHT_TIMEOUT'
        : isNav
          ? 'SCAN_PLAYWRIGHT_NAVIGATE'
          : 'SCAN_FIELD_EXTRACTION';

      await this.onFailureDiagnostic({
        category,
        stage: 'url_scan',
        reason: error?.message || 'Error scanning job posting URL',
        error,
        jobUrl: url,
        isTerminal: false,
        isRetryable: true,
      }).catch(() => {});

      template.isExpired = true;
      return template;
    }
  }

  /**
   * Explores conditional cascading fields in the DOM by testing candidate option values
   * on select dropdowns, radio groups, and checkbox toggles.
   */
  private async exploreCascadingFields(
    page: Page,
    baseFields: ScannedField[],
    compactLogs: boolean
  ): Promise<ScannedField[]> {
    const allFields = [...baseFields];
    const knownFieldIds = new Set(baseFields.map((f) => f.fieldId));
    const knownNames = new Set(baseFields.map((f) => f.name).filter(Boolean));
    const attemptedChoiceOptionFields = new Set<string>();

    // Identify candidate choice fields that might trigger cascading DOM updates
    const choiceFields = baseFields.filter(
      (f) =>
        (f.type === 'select' || f.type === 'radio' || f.type === 'checkbox') &&
        ((f.options && f.options.length > 0) || f.type === 'checkbox')
    );

    // Limit exploration to avoid anti-bot delays (max 6 candidate fields per form)
    const fieldsToTest = choiceFields.slice(0, 6);

    for (const parentField of fieldsToTest) {
      // Determine values to test
      let optionsToTest: string[] = [];
      if (parentField.type === 'checkbox') {
        optionsToTest = ['true'];
      } else if (parentField.options && parentField.options.length > 0) {
        // Prioritize common conditional trigger options like "No", "Yes", "Other", "Decline"
        const priorityTokens = ['no', 'yes', 'other', 'decline', 'male', 'female'];
        const foundPriority = parentField.options.filter((opt) =>
          priorityTokens.some((pt) => opt.toLowerCase() === pt)
        );
        const rest = parentField.options.filter((opt) => !foundPriority.includes(opt));
        optionsToTest = [...foundPriority, ...rest].slice(0, 3);
      }

      for (const optVal of optionsToTest) {
        try {
          const baseline = await captureCascadeBaseline(page, parentField);

          // Select or toggle the option value in the active DOM
          if (parentField.type === 'select') {
            const selSelectors = [
              parentField.metadata?.selector,
              `select#${parentField.name}`,
              `select#${parentField.fieldId}`,
              `#${parentField.name}`,
              `#${parentField.fieldId}`,
              `input[id*="${parentField.name}"]`,
              `input[id*="${parentField.fieldId}"]`,
            ].filter(Boolean) as string[];

            for (const sel of selSelectors) {
              const loc = page.locator(sel).first();
              if ((await loc.count()) > 0) {
                const tagName = await loc.evaluate((el: HTMLElement) => el.tagName.toUpperCase()).catch(() => 'SELECT');
                if (tagName === 'SELECT') {
                  await loc.selectOption({ label: optVal }, { timeout: 1500 }).catch(() => {});
                } else {
                  // React-Select combobox
                  await loc.click({ timeout: 1500 }).catch(() => {});
                  await page.waitForTimeout(100);
                  await loc.pressSequentially(optVal, { delay: 25 }).catch(() => {});
                  await page.waitForTimeout(200);
                  const optLoc = page.locator('.select__option, [id*="-option"]').filter({ hasText: optVal }).first();
                  if ((await optLoc.count()) > 0) {
                    await optLoc.click({ timeout: 1500 }).catch(() => {});
                  }
                }
                break;
              }
            }
          } else if (parentField.type === 'radio') {
            const radioByVal = page
              .locator(
                `input[type="radio"][name="${parentField.name}"][value="${optVal}"], input[type="radio"][name="${parentField.fieldId}"][value="${optVal}"]`
              )
              .first();

            if ((await radioByVal.count()) > 0) {
              await radioByVal.check({ force: true }).catch(() => {});
            } else {
              const labelLoc = page.locator('label').filter({ hasText: optVal }).first();
              if ((await labelLoc.count()) > 0) {
                const innerRadio = labelLoc.locator('input[type="radio"]').first();
                if ((await innerRadio.count()) > 0) {
                  await innerRadio.check({ force: true }).catch(() => {});
                } else {
                  await labelLoc.click({ force: true }).catch(() => {});
                }
              }
            }
          } else if (parentField.type === 'checkbox') {
            const cb = page.locator(parentField.metadata?.selector || `input[type="checkbox"]#${parentField.fieldId}`).first();
            if ((await cb.count()) > 0) {
              await cb.check({ force: true }).catch(() => {});
            }
          }

          // Wait 300ms for DOM mutations
          await page.waitForTimeout(300);

          // Check for newly visible form fields relative to baseline
          const baselineSet = new Set(baseline.visibleFieldKeys);
          const currentVisible = await extractVisibleFormFields(page);
          const newlyVisible = currentVisible.filter((f) => {
            const key = `${f.name || ''}:${f.fieldId}`;
            return !baselineSet.has(key) && !knownFieldIds.has(f.fieldId) && (!f.name || !knownNames.has(f.name));
          });

          // Transaction rollback & verification: restore baseline
          const restored = await restoreCascadeBaseline(page, baseline);
          if (!restored) {
            // Non-terminal discard: DOM does not allow pristine rollback without reload; safely discard probe
            continue;
          }

          const newlyVisibleWithRequiredState = await markHiddenRequiredFields(page, newlyVisible);
          for (const newField of newlyVisibleWithRequiredState) {
            const existing = allFields.find(
              (f) => f.fieldId === newField.fieldId || (newField.name && f.name === newField.name)
            );
            if (existing) {
              if (existing.metadata?.dependsOn && existing.metadata.dependsOn !== parentField.fieldId) {
                existing.metadata.ambiguousAttribution = true;
              } else if (existing.metadata?.dependsOn === parentField.fieldId) {
                const trigs =
                  existing.metadata.triggerValues || (existing.metadata.triggerValue ? [existing.metadata.triggerValue] : []);
                if (!trigs.includes(optVal)) {
                  existing.metadata.triggerValues = [...trigs, optVal];
                }
              }
            } else {
              knownFieldIds.add(newField.fieldId);
              if (newField.name) knownNames.add(newField.name);

              newField.metadata = {
                ...(newField.metadata || {}),
                dependsOn: parentField.fieldId,
                triggerValue: optVal,
                triggerValues: [optVal],
              };

              allFields.push(newField);
              if (!compactLogs) {
                log.info(
                  `[Playwright Scanner] 🔗 Detected cascading field "${newField.label}" (${newField.fieldId}) triggered by ${parentField.fieldId} = "${optVal}"`
                );
              }
            }
          }

          const choiceFieldsToEnrich: ScannedField[] = [];
          for (const field of allFields) {
            const key = `${field.name}:${field.fieldId}`;
            if (
              (field.type !== 'select' && field.type !== 'radio') ||
              (Array.isArray(field.options) && field.options.length > 0) ||
              attemptedChoiceOptionFields.has(key)
            ) continue;

            let isVisible = false;
            for (const value of [field.name, field.fieldId]) {
              if (!value) continue;
              const label = page.locator(`label[for=${JSON.stringify(value)}]`).first();
              if (await label.count() && await label.isVisible()) {
                isVisible = true;
                break;
              }
            }
            if (isVisible) {
              attemptedChoiceOptionFields.add(key);
              choiceFieldsToEnrich.push(field);
            }
          }

          const enrichedChoiceFields = await enrichMissingChoiceOptions(
            page,
            choiceFieldsToEnrich,
            choiceCaptureReporter(compactLogs),
          );
          for (const enrichedField of enrichedChoiceFields) {
            const field = allFields.find((candidate) => (
              candidate.name === enrichedField.name && candidate.fieldId === enrichedField.fieldId
            ));
            if (field) {
              if (enrichedField.options?.length) field.options = enrichedField.options;
              if (enrichedField.optionsComplete !== undefined) {
                field.optionsComplete = enrichedField.optionsComplete;
              }
            }
          }
        } catch {
          // Continue exploration resiliently
        }
      }
    }

    return allFields;
  }
}
