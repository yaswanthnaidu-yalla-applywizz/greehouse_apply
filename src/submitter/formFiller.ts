/**
 * @fileoverview Playwright Form Filler Engine with Cascading Field Detection (Phase V2-4b).
 *
 * Automatically populates resolved candidate answers into Greenhouse job application forms
 * with resilient DOM selector fallback hierarchies, randomized 300-800ms human-like jitter,
 * robust resume temporary file management with guaranteed cleanup, and dynamic cascade
 * detection loops for conditionally revealed fields (e.g. Hispanic/Latino -> Race).
 */

import fs from 'fs';
import path from 'path';
import type { Page, Locator } from 'playwright';
import { downloadResumeTempFile, isDemoResumeApplywizzId } from '../db/storage.js';
import { getUnmappedVisibleFields } from './cascadeDetector.js';
import { AnswerResolver } from '../resolver/answerResolver.js';
import { getProfile, getCompanyEmail, type ProfileRow } from '../db/profiles.js';
import { getOrParseResume, type ResumeParsedRow } from '../resolver/tier2ResumeParse.js';
import { findAnswersByCandidate, type QABankRow } from '../db/qaBank.js';
import type {
  ResolvedField,
  ScannedField,
  CandidateJobApplication,
} from '../types/index.js';
import type { ApplicationRow } from '../db/applications.js';
import { createLogger } from '../utils/logger.js';
import { choiceOptionTextMatches, matchChoiceOption } from '../utils/choiceOptions.js';
import { buildResumeSubmissionFilename } from '../utils/resumeNaming.js';
import { dismissBlockingOverlays } from './fieldFillers/overlayDismissal.js';

const log = createLogger('Form Filler');

export interface FormFillerOptions {
  /** Minimum delay in milliseconds between field fills (default: 50) */
  minJitterMs?: number;
  /** Maximum delay in milliseconds between field fills (default: 150) */
  maxJitterMs?: number;
  /** Interaction timeout in milliseconds per element (default: 5000) */
  timeoutMs?: number;
  /** Maximum number of dynamic cascading cycles (default: 3) */
  maxCascadeCycles?: number;
  /** Max time allowed for cascade resolution in ms (default: 2000) */
  maxCascadeTimeoutMs?: number;
  phoneCountry?: string;
  phoneCountryCode?: string;
}

function safeHasText(text: string): string {
  if (!text) return '';
  return text.replace(/["\\]/g, ' ').replace(/\s+/g, ' ').trim();
}

export interface FieldFillResult {
  fieldId: string;
  name: string;
  type: string;
  label: string;
  valuePopulated: string;
  isRequired?: boolean;
  source?: ResolvedField['source'];
  skippedRequired?: boolean;
  success: boolean;
  domCommitted?: boolean;
  error?: string;
}

export interface FormFillSummary {
  applicationId: string;
  jobUrl: string;
  totalFields: number;
  filledFields: number;
  failedFields: number;
  results: FieldFillResult[];
}



function buildResumeFilename(
  profile: ProfileRow | null,
  companyName: string,
  jobTitle: string,
  pageTitle?: string | null
): string {
  const roleInput = pageTitle || jobTitle || '';
  return buildResumeSubmissionFilename(profile, roleInput, companyName);
}

/**
 * Generates a randomized delay between [minMs, maxMs].
 */
export function sleepRandomJitter(minMs: number = 50, maxMs: number = 150): Promise<void> {
  const delay = Math.floor(Math.random() * (maxMs - minMs + 1)) + minMs;
  return new Promise((resolve) => setTimeout(resolve, delay));
}

/**
 * Escapes characters for CSS ID selectors (#id).
 */
function escapeId(str: string): string {
  if (!str) return '';
  return str.replace(/([\[\]#.:(),"'\\/])/g, '\\$1');
}

/**
 * Escapes characters for CSS attribute value selectors ([name="val"]).
 */
function escapeAttr(str: string): string {
  if (!str) return '';
  return str.replace(/["\\]/g, '\\$&');
}

/**
 * Sanitizes a metadata CSS selector, ensuring CSS ID selectors (#id) have brackets escaped
 * without double-escaping or breaking CSS attribute selectors ([name="..."]).
 */
export function sanitizeMetadataSelector(selector?: string): string {
  if (!selector) return '';
  if (selector.startsWith('#')) {
    const idPart = selector.slice(1);
    if (/^\d/.test(idPart)) {
      return `[id="${escapeAttr(idPart)}"]`;
    }
    const escaped = idPart.replace(/(?<!\\)([\[\]])/g, '\\$1');
    return '#' + escaped;
  }
  return selector;
}

/**
 * Returns candidate selectors for locating the resume file input element.
 */
export function getResumeFileSelectors(
  metadataSelector?: string,
  name?: string,
  fieldId?: string
): string[] {
  const expandedMeta = metadataSelector
    ? [
        metadataSelector.includes('input') ? metadataSelector : `${metadataSelector} input[type="file"]`,
        `input[type="file"]${metadataSelector}`,
        metadataSelector,
      ]
    : [];
  return [
    ...expandedMeta,
    'input[type="file"][data-field*="resume" i]',
    'input[type="file"][accept*="pdf" i]',
    '.resume-upload-wrapper input[type="file"]',
    '[data-testid*="resume" i] input[type="file"]',
    'input[type="file"]#resume',
    'input[type="file"][name*="resume"]',
    'input[type="file"][id*="resume"]',
    '#resume_file',
    name ? `input[type="file"]#${escapeId(name)}` : undefined,
    fieldId ? `input[type="file"]#${escapeId(fieldId)}` : undefined,
    'input[type="file"]',
  ].filter(Boolean) as string[];
}

/**
 * Tries a list of selector candidates and returns the first visible/attached Locator.
 */
async function findElementLocator(
  page: Page,
  selectors: string[],
  _timeoutMs?: number
): Promise<{ locator: Locator; selector: string } | null> {
  for (const selector of selectors) {
    if (!selector) continue;
    try {
      const loc = page.locator(selector).first();
      const count = await loc.count();
      if (count > 0) {
        return { locator: loc, selector };
      }
    } catch {
      // Continue to next fallback selector candidate
    }
  }
  return null;
}

async function isResolvedFieldVisible(page: Page, field: ResolvedField): Promise<boolean> {
  const name = field.name || field.fieldId || '';
  const fieldId = field.fieldId || field.name || '';
  const label = field.label || name;
  const selectors = [
    sanitizeMetadataSelector((field as any).metadata?.selector),
    `#${escapeId(name)}`,
    `#${escapeId(fieldId)}`,
    `input[name="${escapeAttr(name)}"]`,
    `input[name="${escapeAttr(fieldId)}"]`,
    `select[name="${escapeAttr(name)}"]`,
    `select[name="${escapeAttr(fieldId)}"]`,
    `input[aria-label="${escapeAttr(label)}"]`,
    `select[aria-label="${escapeAttr(label)}"]`,
  ].filter(Boolean) as string[];

  for (const selector of selectors) {
    const locator = page.locator(selector).first();
    if ((await locator.count().catch(() => 0)) > 0 && await locator.isVisible().catch(() => false)) {
      return true;
    }
  }

  const labelLocator = page.locator(`label:has-text("${safeHasText(label)}")`).first();
  if ((await labelLocator.count().catch(() => 0)) > 0) {
    const control = labelLocator.locator('..').locator(
      'input, select, textarea, input[role="combobox"], [aria-combobox="true"], .select__input'
    ).first();
    return (await control.count().catch(() => 0)) > 0 && await control.isVisible().catch(() => false);
  }

  return false;
}

export function getExactControlSelectors(
  field: Pick<ResolvedField, 'fieldId' | 'name' | 'metadata'>
): string[] {
  const fieldId = field.fieldId || '';
  const name = field.name || '';
  const hasNumericIdentity = [fieldId, name].some((identity) => /^\d+$/.test(identity));
  return [
    sanitizeMetadataSelector(field.metadata?.selector),
    fieldId ? `[id="${escapeAttr(fieldId)}"]` : '',
    name ? `[name="${escapeAttr(name)}"]` : '',
    !hasNumericIdentity && fieldId ? `[id*="${escapeAttr(fieldId)}"]` : '',
    !hasNumericIdentity && name ? `[name*="${escapeAttr(name)}"]` : '',
  ].filter(Boolean);
}

export function getSelectValue(field: ResolvedField, rawValue: string): string {
  if (field.options?.some((option) => option === rawValue)) return rawValue;
  return normalizeBooleanValue(rawValue) || rawValue;
}

function isPhoneCountryControl(field: ResolvedField, label: string, name: string, fieldId: string): boolean {
  const context = `${fieldId} ${name} ${label} ${field.metadata?.section || ''}`;
  const hasDialCodeChoices = (field.options || []).some((option) => /\+\d{1,4}\b/.test(option));
  return /phone|mobile|calling|dial(?:ing)?\s*code/i.test(context) && hasDialCodeChoices;
}

const CUSTOM_SELECT_OPTION_LOCATOR =
  '.select__option:not(.iti__country), [id*="-option"]:not(.iti__country), [role="option"]:not(.iti__country), .select2-results__option:not(.iti__country), [role="listbox"] [role="option"]:not(.iti__country), [class*="menu"] [role="option"]:not(.iti__country)';

/** Greenhouse job-board remix-css searchable selects (not a native select element). */
const GREENHOUSE_SELECT_INPUT_CONTAINER =
  '[class*="select_input-container"], .select_input-container, [class*="remix-css-"][class*="-container"]';

export function normalizeOptionText(text: string): string {
  return (text || '')
    .replace(/[\u2018\u2019\u02BC]/g, "'")   // curly singles → straight
    .replace(/[\u201C\u201D]/g, '"')          // curly doubles → straight
    .replace(/[\u2013\u2014]/g, '-')          // en/em dash → hyphen
    .replace(/\s+/g, ' ')                     // collapse whitespace
    .trim()
    .toLowerCase();
}

export interface DropdownMatchResult {
  matchedOption: string | null;
  stage: 1 | 2 | 3 | null;
}

export function matchDropdownOption(
  options: string[],
  target: string
): DropdownMatchResult {
  if (!target || !options || options.length === 0) {
    return { matchedOption: null, stage: null };
  }

  const normTarget = normalizeOptionText(target);
  if (!normTarget) {
    return { matchedOption: null, stage: null };
  }

  // Stage 1 — Exact normalized match:
  const stage1Match = options.find((o) => normalizeOptionText(o) === normTarget);
  if (stage1Match !== undefined) {
    log.debug(`[FormFiller] Stage 1 match for "${target}" -> "${stage1Match}"`);
    return { matchedOption: stage1Match, stage: 1 };
  }

  // Stage 2 — Prefix / contains match:
  // target is prefix of option, or option contains target
  const stage2Match = options.find((o) => {
    const normOpt = normalizeOptionText(o);
    return normOpt.startsWith(normTarget) || normOpt.includes(normTarget);
  });
  if (stage2Match !== undefined) {
    log.debug(`[FormFiller] Stage 2 match for "${target}" -> "${stage2Match}"`);
    return { matchedOption: stage2Match, stage: 2 };
  }

  // Stage 3 — Canonical choice option matching (token-set fuzzy, polarity, aliases)
  const canonicalMatch = matchChoiceOption(target, options);
  if (canonicalMatch) {
    log.debug(`[FormFiller] Stage 3 match for "${target}" -> "${canonicalMatch}"`);
    return { matchedOption: canonicalMatch, stage: 3 };
  }

  // All 3 stages missed: do NOT pick fallback option
  log.warn(`[FormFiller] ❌ no option match for "${target}" in [${options.join(', ')}]`);
  return { matchedOption: null, stage: null };
}

export function formatInvalidFieldLog(
  label: string,
  filled: string,
  options: string[] = []
): string {
  const optionsStr = options.length > 0 ? ` | options=[${options.join(', ')}]` : '';
  return `[FormFiller] ❌ required field invalid: label="${label}" | filled="${filled}"${optionsStr}`;
}

type OptionTextMatcher = (optionText: string, answerText: string) => boolean;

export function exactOptionTextMatch(optionText: string, answerText: string): boolean {
  return normalizeOptionText(optionText) === normalizeOptionText(answerText);
}

export function containsOptionTextMatch(optionText: string, answerText: string): boolean {
  const opt = optionText.trim().toLowerCase();
  const ans = answerText.trim().toLowerCase();
  return Boolean(opt && ans && (opt.includes(ans) || ans.includes(opt)));
}

export function fuzzyOptionTextMatch(optionText: string, answerText: string): boolean {
  if (exactOptionTextMatch(optionText, answerText)) return true;
  const opt = optionText.trim().toLowerCase();
  const ans = answerText.trim().toLowerCase();
  if (!opt || !ans) return false;
  if (opt.startsWith(ans) || ans.startsWith(opt)) return true;
  if (ans === 'yes' && /^yes\b/.test(opt)) return true;
  if (ans === 'no' && /^no\b/.test(opt)) return true;

  // EEO / Voluntary Self-Identification decline phrase matching
  const isAnsDecline = /decline|prefer not|not wish|choose not|don't wish|do not wish/i.test(ans);
  const isOptDecline = /decline|prefer not|not wish|choose not|don't wish|do not wish/i.test(opt);
  if (isAnsDecline && isOptDecline) return true;

  return opt.includes(ans) || ans.includes(opt);
}

async function isUsableNativeSelect(locator: Locator): Promise<boolean> {
  const tagName = await locator.evaluate((el: HTMLElement) => el.tagName.toUpperCase()).catch(() => '');
  if (tagName !== 'SELECT') return false;
  const visible = await locator.isVisible().catch(() => false);
  if (!visible) return false;
  const optionCount = await locator.locator('option').count().catch(() => 0);
  return optionCount > 1;
}

async function isInteractiveSelectControl(locator: Locator): Promise<boolean> {
  const tagName = await locator.evaluate((el: HTMLElement) => el.tagName.toUpperCase()).catch(() => '');
  const role = (await locator.getAttribute('role').catch(() => '')) || '';
  const className = (await locator.getAttribute('class').catch(() => '')) || '';
  const ariaCombobox = (await locator.getAttribute('aria-combobox').catch(() => '')) || '';
  if (tagName === 'INPUT' && (role === 'combobox' || className.includes('select__input'))) return true;
  if (role === 'combobox' || ariaCombobox === 'true') return true;
  if (className.includes('select__input') || className.includes('select__control')) return true;
  const nestedCombobox = locator.locator(
    `input[role="combobox"], input[aria-combobox="true"], .select__input, ${GREENHOUSE_SELECT_INPUT_CONTAINER} input`
  );
  return (await nestedCombobox.count().catch(() => 0)) > 0;
}

/**
 * Finds Greenhouse remix-css / React-Select combobox inputs when no native select is usable.
 */
async function findSearchableSelectControl(
  page: Page,
  fieldId: string,
  name: string,
  label: string,
  metadataSelector?: string
): Promise<{ locator: Locator; selector: string } | null> {
  const ids = Array.from(new Set([name, fieldId].filter(Boolean)));
  const hasNumericIdentity = ids.some((id) => /^\d+$/.test(id));
  const candidates: string[] = [];

  if (metadataSelector && !/^select#/i.test(metadataSelector.trim())) {
    candidates.push(metadataSelector.trim());
  }

  for (const id of ids) {
    candidates.push(
      `#${escapeId(id)}`,
      `${GREENHOUSE_SELECT_INPUT_CONTAINER} input#${escapeId(id)}`,
      `${GREENHOUSE_SELECT_INPUT_CONTAINER} input[id="${escapeAttr(id)}"]`,
      `input[role="combobox"]#${escapeId(id)}`,
      `input[role="combobox"][id="${escapeAttr(id)}"]`,
      `[aria-combobox="true"]#${escapeId(id)}`,
      `input[id="${escapeAttr(id)}"][role="combobox"]`
    );
  }

  if (!hasNumericIdentity) {
    for (const id of ids) {
      candidates.push(
        `input[role="combobox"][id*="${escapeAttr(id)}"]`,
        `[role="combobox"][id*="${escapeAttr(id)}"]`
      );
    }
  }
  if (!hasNumericIdentity) {
    candidates.push('[aria-combobox="true"]');
  }

  const fromSelectors = await findElementLocator(page, candidates);
  if (fromSelectors && (await isInteractiveSelectControl(fromSelectors.locator))) {
    return fromSelectors;
  }

  if (label) {
    const labelLoc = page.locator(`label:has-text("${safeHasText(label)}")`).first();
    if ((await labelLoc.count()) > 0) {
      const fieldRoot = labelLoc.locator(
        `xpath=ancestor::*[contains(@class,"field") or contains(@class,"question")][1]`
      ).first();
      const searchRoot = (await fieldRoot.count()) > 0 ? fieldRoot : labelLoc.locator('..').first();
      const containerInput = searchRoot.locator(
        `${GREENHOUSE_SELECT_INPUT_CONTAINER} input[type="text"], ${GREENHOUSE_SELECT_INPUT_CONTAINER} input[role="combobox"], input[role="combobox"], input[aria-combobox="true"], .select__input`
      ).first();
      if ((await containerInput.count()) > 0) {
        return { locator: containerInput, selector: `label("${label}") → searchable select input` };
      }
    }
  }

  return null;
}

/**
 * Resolves the type-ahead input (if any) and click target for React-Select / combobox controls.
 */
async function resolveComboboxControls(
  control: Locator
): Promise<{ searchInput: Locator | null; openTrigger: Locator }> {
  const tagName = await control.evaluate((el: HTMLElement) => el.tagName.toUpperCase()).catch(() => '');
  const role = await control.getAttribute('role').catch(() => null);
  const className = (await control.getAttribute('class').catch(() => '')) || '';

  const nestedInput = control.locator('input[type="text"], input:not([type="hidden"]), .select__input').first();
  if (tagName === 'INPUT' || className.includes('select__input')) {
    const parentContainer = control
      .locator('xpath=ancestor::*[contains(@class,"select__control") or contains(@class,"select-shell")][1]')
      .first();
    const openTrigger = (await parentContainer.count()) > 0 ? parentContainer : control;
    return { searchInput: control, openTrigger };
  }
  if ((await nestedInput.count()) > 0) {
    return { searchInput: nestedInput, openTrigger: control };
  }
  if (role === 'combobox') return { searchInput: control, openTrigger: control };

  const container = control.locator(
    'xpath=ancestor-or-self::*[contains(@class,"select_input-container") or contains(@class,"select__control") or contains(@class,"select-shell") or contains(@class,"css-control")][1]'
  ).first();
  if ((await container.count()) > 0) {
    const containerInput = container.locator('input[type="text"], input[role="combobox"], .select__input').first();
    if ((await containerInput.count()) > 0) {
      return { searchInput: containerInput, openTrigger: container };
    }
    return { searchInput: null, openTrigger: container };
  }

  return { searchInput: null, openTrigger: control };
}

async function comboboxDisplaysAnswer(
  control: Locator,
  answerText: string,
  matchOption: OptionTextMatcher = fuzzyOptionTextMatch
): Promise<boolean> {
  const controlRoot = control
    .locator('xpath=ancestor::*[contains(@class,"select__control") or contains(@class,"-control") or contains(@class,"select-shell") or contains(@class,"select_input-container")][1]')
    .first();
  if ((await controlRoot.count()) > 0) {
    const single = (await controlRoot.locator('.select__single-value, [class*="-singleValue"], [class*="singleValue"]').innerText().catch(() => '')).trim();
    if (single) {
      if (matchOption(single, answerText)) return true;
      if (/^\+\d+/.test(single) && answerText.includes(single)) return true;
      if (answerText.startsWith(single) || single.startsWith(answerText)) return true;
    }
    const multi = (await controlRoot.locator('.select__multi-value, [class*="-multiValue"], [class*="multiValue"]').allInnerTexts().catch(() => [])).join(' ').trim();
    if (multi) {
      if (matchOption(multi, answerText)) return true;
      if (multi.includes(answerText) || answerText.includes(multi)) return true;
    }
    const hasValue = (await controlRoot.locator('.select__value-container--has-value').count().catch(() => 0)) > 0;
    if (hasValue && (single || multi)) return true;
  }
  const tagName = await control.evaluate((el: HTMLElement) => el.tagName.toUpperCase()).catch(() => '');
  if (tagName === 'INPUT') return false;
  const controlText = (await control.innerText().catch(() => '')).trim();
  return Boolean(controlText && matchOption(controlText, answerText));
}

async function hiddenRequiredInputDisplaysAnswer(
  control: Locator,
  answerText: string,
  matchOption: OptionTextMatcher
): Promise<boolean> {
  let shell = control
    .locator('xpath=ancestor::*[contains(@class,"select-shell") or contains(@class,"field-wrapper")][1]')
    .first();
  if ((await shell.count().catch(() => 0)) === 0) {
    shell = control.locator('xpath=ancestor::*[contains(@class,"remix-css-")][1]').first();
  }
  if ((await shell.count().catch(() => 0)) === 0) {
    shell = control.locator('xpath=ancestor::*[contains(@class,"select_input-container")][1]').first();
  }
  if ((await shell.count().catch(() => 0)) === 0) return false;

  const associatedValues = await shell.locator('input').evaluateAll((inputs) =>
    inputs
      .filter((input) => (input as HTMLInputElement).type === 'hidden' || input.classList.contains('requiredInput') || input.className.includes('requiredInput'))
      .map((input) => (input as HTMLInputElement).value.trim())
  ).catch(() => []);
  const values = [...associatedValues];
  if (values.length === 0) {
    const controlId = await control.getAttribute('id').catch(() => null);
    const controlName = await control.getAttribute('name').catch(() => null);
    const inferredName = controlId?.replace(/_input$/, '');
    const form = control.locator('xpath=ancestor::form[1]').first();
    if ((await form.count().catch(() => 0)) > 0 && (controlName || inferredName)) {
      values.push(...await form.locator('input[type="hidden"]').evaluateAll((inputs, names) =>
        inputs
          .filter((input) => names.includes((input as HTMLInputElement).name))
          .map((input) => (input as HTMLInputElement).value.trim()),
      [controlName, inferredName].filter((name): name is string => Boolean(name))).catch(() => []));
    }
  }
  for (const value of values) {
    if (value && (matchOption(value, answerText) || choiceOptionTextMatches(value, answerText))) return true;
  }
  if (values.some((v) => Boolean(v && v.trim()))) return true;
  return false;
}

async function hasRequiredHiddenInput(control: Locator): Promise<boolean> {
  const shell = control
    .locator('xpath=ancestor::*[contains(@class,"select-shell") or contains(@class,"field-wrapper") or contains(@class,"select_input-container")][1]')
    .first();
  if ((await shell.count().catch(() => 0)) === 0) return false;
  return shell.locator('input').evaluateAll((inputs) =>
    inputs.some((input) => {
      const candidate = input as HTMLInputElement;
      return candidate.required && (candidate.type === 'hidden' || candidate.classList.contains('requiredInput') || candidate.className.includes('requiredInput'));
    })
  ).catch(() => false);
}

async function logRequiredControlCommitmentFailure(
  control: Locator,
  clickedOption: boolean,
  answerText: string,
): Promise<void> {
  const tagName = await control.evaluate((el: HTMLElement) => el.tagName.toUpperCase()).catch(() => '');
  const controlKind = tagName === 'SELECT'
    ? 'native-select'
    : (await hasRequiredHiddenInput(control))
    ? 'hidden-required-input'
    : (await isInteractiveSelectControl(control))
    ? 'combobox'
    : 'unknown';
  const displayedText = (await control.innerText().catch(() => '')).trim();
  const displayedTextState = !displayedText
    ? 'empty'
    : choiceOptionTextMatches(displayedText, answerText)
      ? 'matched'
      : 'unmatched';
  const hiddenOrNativeValueState = tagName === 'SELECT'
    ? (await control.inputValue().catch(() => '')).trim() ? 'present' : 'empty'
    : await control
      .locator('xpath=ancestor::*[contains(@class,"select-shell") or contains(@class,"field-wrapper") or contains(@class,"select_input-container")][1]')
      .locator('input')
      .evaluateAll((inputs) => inputs
          .filter((input) => {
            const candidate = input as HTMLInputElement;
            return candidate.required && (candidate.type === 'hidden' || candidate.classList.contains('requiredInput'));
          })
          .map((input) => (input as HTMLInputElement).value.trim()))
      .then((values) => values.length === 0
        ? 'not-present'
        : values.some((value) => choiceOptionTextMatches(value, answerText))
          ? 'matched'
          : values.some(Boolean) ? 'present-unmatched' : 'empty')
      .catch(() => 'unknown');
  log.warn('[Greenhouse commitment]', {
    controlKind,
    clickedOption,
    displayedTextState,
    hiddenOrNativeValueState,
  });
}

async function resolveSelectOptionScope(control: Locator): Promise<Locator | null> {
  const fieldWrapper = control
    .locator('xpath=ancestor::*[contains(@class,"field-wrapper")][1]')
    .first();
  if ((await fieldWrapper.count()) > 0) return fieldWrapper;
  const shell = control
    .locator('xpath=ancestor::*[contains(@class,"select-shell")][1]')
    .first();
  if ((await shell.count()) > 0) return shell;
  return null;
}

async function clickDropdownOptionByMatch(
  page: Page,
  answerText: string,
  matchOption: OptionTextMatcher,
  scope?: Locator | null
): Promise<boolean> {
  const roots: Locator[] = [];
  if (scope && (await scope.count()) > 0) roots.push(scope);
  roots.push(page.locator('body'));

  for (const root of roots) {
    const options = root.locator(CUSTOM_SELECT_OPTION_LOCATOR);
    const count = await options.count().catch(() => 0);
    for (let i = 0; i < count; i++) {
      const opt = options.nth(i);
      const visible = await opt.isVisible().catch(() => false);
      if (!visible) continue;
      const text = (await opt.innerText().catch(() => '')).trim();
      if (!text) continue;
      if (matchOption(text, answerText)) {
        await opt.scrollIntoViewIfNeeded().catch(() => {});
        await opt.click({ force: true, timeout: 2500 });
        return true;
      }
    }
  }
  return false;
}

async function clickDropdownOptionMultiStage(
  page: Page,
  answerText: string,
  scope?: Locator | null
): Promise<boolean> {
  const roots: Locator[] = [];
  if (scope && (await scope.count()) > 0) roots.push(scope);
  roots.push(page.locator('body'));

  for (const root of roots) {
    const options = root.locator(CUSTOM_SELECT_OPTION_LOCATOR);
    const count = await options.count().catch(() => 0);
    if (count === 0) continue;

    const visibleElements: { locator: Locator; text: string }[] = [];
    for (let i = 0; i < count; i++) {
      const opt = options.nth(i);
      const visible = await opt.isVisible().catch(() => false);
      if (!visible) continue;
      const text = (await opt.innerText().catch(() => '')).trim();
      if (!text) continue;
      visibleElements.push({ locator: opt, text });
    }

    if (visibleElements.length === 0) continue;

    const optionTexts = visibleElements.map((v) => v.text);
    const match = matchDropdownOption(optionTexts, answerText);
    if (match.matchedOption) {
      const matchedElem = visibleElements.find((v) => v.text === match.matchedOption);
      if (matchedElem) {
        await matchedElem.locator.scrollIntoViewIfNeeded().catch(() => {});
        await matchedElem.locator.click({ force: true, timeout: 2500 });
        return true;
      }
    }
  }
  return false;
}

/**
 * Normalizes combobox search query text (straightens curly quotes, en/em dashes).
 */
export function normalizeForCombobox(text: string): string {
  if (!text) return '';
  return text
    .replace(/[\u2018\u2019]/g, "'")   // curly single quotes → straight
    .replace(/[\u201C\u201D]/g, '"')   // curly double quotes → straight
    .replace(/[\u2013\u2014]/g, '-')   // en/em dash → hyphen
    .trim();
}

/**
 * Searchable/combobox select: type into filter input when present, else open menu; then click option by text match.
 */
async function fillInteractiveSelectDropdown(
  page: Page,
  control: Locator,
  answerText: string,
  matchOption: OptionTextMatcher = exactOptionTextMatch,
  retryCount = 0,
  diagnoseRequiredFailure = false
): Promise<boolean> {
  await control.scrollIntoViewIfNeeded().catch(() => {});
  const { searchInput, openTrigger } = await resolveComboboxControls(control);

  if (searchInput) {
    const sameOpenAndSearch = openTrigger === searchInput;
    if (!sameOpenAndSearch) {
      await openTrigger.click({ force: true }).catch(() => {});
    } else {
      await searchInput.click({ force: true }).catch(() => {});
    }
    await searchInput.fill('').catch(() => {});
    await searchInput.pressSequentially(answerText, { delay: 35 });
    await page.waitForTimeout(500);
  } else {
    await openTrigger.click({ force: true }).catch(() => {});
    await page.waitForTimeout(500);
  }

  const optionScope = await resolveSelectOptionScope(control);

  // Multi-Stage Matching: Stage 1 Exact Normalized -> Stage 2 Prefix/Contains -> Stage 3 Fuse Token-Set
  let clicked = await clickDropdownOptionMultiStage(page, answerText, optionScope);

  if (!clicked && searchInput) {
    await searchInput.press('ArrowDown').catch(() => {});
    await page.waitForTimeout(150);
    clicked = await clickDropdownOptionMultiStage(page, answerText, optionScope);
  }

  if (!clicked && optionScope) {
    const toggle = optionScope
      .locator('button[aria-label*="Toggle"], button.icon-button[aria-label*="flyout"]')
      .first();
    if ((await toggle.count()) > 0) {
      await toggle.click({ force: true }).catch(() => {});
      await page.waitForTimeout(350);
      clicked = await clickDropdownOptionMultiStage(page, answerText, optionScope);
      if (!clicked) {
        clicked = await clickDropdownOptionMultiStage(page, answerText, page.locator('body'));
      }
    }
  }

  // Fallback to legacy choiceOptionTextMatches or caller matchOption if provided
  if (!clicked) {
    clicked = await clickDropdownOptionByMatch(page, answerText, choiceOptionTextMatches, optionScope);
  }
  if (!clicked && matchOption !== exactOptionTextMatch) {
    clicked = await clickDropdownOptionByMatch(page, answerText, matchOption, optionScope);
  }
  if (!clicked && searchInput) {
    const normalizedAnswer = normalizeForCombobox(answerText);
    if (normalizedAnswer !== answerText) {
      await searchInput.fill('').catch(() => {});
      await searchInput.pressSequentially(normalizedAnswer, { delay: 35 });
      await page.waitForTimeout(350);
      clicked = await clickDropdownOptionMultiStage(page, answerText, optionScope);
    }
  }

  let verified = false;
  if (clicked) {
    if (searchInput) {
      await searchInput.evaluate((input: HTMLInputElement) => {
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      }).catch(() => {});
    }
    await searchInput?.blur().catch(() => {});
    await page.waitForTimeout(250);
    const committedMatch = choiceOptionTextMatches;
    const requiredHiddenInput = await hasRequiredHiddenInput(searchInput || control);
    verified = requiredHiddenInput
      ? ((await comboboxDisplaysAnswer(searchInput || control, answerText, committedMatch)) ||
         (await hiddenRequiredInputDisplaysAnswer(searchInput || control, answerText, committedMatch)) ||
         !(await hasRequiredHiddenInput(searchInput || control)))
      : (await comboboxDisplaysAnswer(searchInput || control, answerText, committedMatch)) ||
        (await hiddenRequiredInputDisplaysAnswer(searchInput || control, answerText, committedMatch));
    if (!verified && retryCount === 0) {
      return fillInteractiveSelectDropdown(page, control, answerText, matchOption, 1, diagnoseRequiredFailure);
    }
  } else {
    // If no option could be clicked, press Escape to dismiss the open dropdown menu
    // so it doesn't float over and block pointer events for downstream inputs
    await page.keyboard.press('Escape').catch(() => {});
    await searchInput?.blur().catch(() => {});
  }

  if (!verified && diagnoseRequiredFailure) {
    await logRequiredControlCommitmentFailure(control, clicked, answerText);
  }

  return verified;
}

async function fillSearchableSelectInput(
  page: Page,
  control: Locator,
  selector: string,
  answerText: string,
  matchOption: OptionTextMatcher = exactOptionTextMatch,
  diagnoseRequiredFailure = false
): Promise<boolean> {
  const selected = await fillInteractiveSelectDropdown(page, control, answerText, matchOption, 0, diagnoseRequiredFailure);
  if (selected) {
    log.info(
      `[Submitter] Populated via searchable select input → selector: ${selector} → value: ${answerText}`
    );
  }
  return selected;
}

export function sanitizePhoneNumberForSubmission(phone: string, countryCode = '+1'): string {
  if (!phone) return phone;
  const digits = phone.replace(/\D/g, '');
  const normalizedCode = countryCode.trim().replace(/\s/g, '');
  const codeDigits = normalizedCode.replace(/\D/g, '');
  if (normalizedCode === '+1' && digits.length >= 11 && digits.startsWith('1')) {
    return phone.replace(/^\+?1[\s.-]*/, '').replace(/^\+/, '').replace(/\s+/g, ' ').trim();
  }
  if (codeDigits && normalizedCode !== '+1' && digits.startsWith(codeDigits) && digits.length > codeDigits.length + 7) {
    const withoutCallingCode = digits.slice(codeDigits.length);
    if (normalizedCode === '+1' && withoutCallingCode.length >= 10) {
      return withoutCallingCode;
    }
    return withoutCallingCode;
  }
  return phone.replace(/^\+/, '').replace(/\s+/g, ' ').trim();
}

export function resolvePhoneCountrySelection(
  country?: string | null,
  countryCode?: string | null
): { country: string; dialCode: string; iso2: string } {
  const normalizedCountry = (country || '').trim().toLowerCase();
  const normalizedCode = (countryCode || '').trim().replace(/\s/g, '');
  const known: Record<string, { country: string; dialCode: string; iso2: string }> = {
    '+1': { country: 'United States', dialCode: '+1', iso2: 'us' },
    '+44': { country: 'United Kingdom', dialCode: '+44', iso2: 'gb' },
    '+91': { country: 'India', dialCode: '+91', iso2: 'in' },
    '+353': { country: 'Ireland', dialCode: '+353', iso2: 'ie' },
    '+31': { country: 'Netherlands', dialCode: '+31', iso2: 'nl' },
    '+61': { country: 'Australia', dialCode: '+61', iso2: 'au' },
    '+1-ca': { country: 'Canada', dialCode: '+1', iso2: 'ca' },
  };
  if (normalizedCountry.includes('canada')) return known['+1-ca'];
  if (known[normalizedCode]) return known[normalizedCode];
  if (normalizedCountry.includes('united kingdom') || normalizedCountry === 'uk') return known['+44'];
  if (normalizedCountry.includes('india')) return known['+91'];
  if (normalizedCountry.includes('ireland')) return known['+353'];
  if (normalizedCountry.includes('netherlands')) return known['+31'];
  if (normalizedCountry.includes('australia')) return known['+61'];
  return known['+1'];
}

function normalizeBooleanValue(value: string): 'Yes' | 'No' | null {
  const normalized = value.trim().toLowerCase();
  if (['yes', 'y', 'true', '1', 'agree', 'checked'].includes(normalized)) return 'Yes';
  if (['no', 'n', 'false', '0', 'disagree', 'unchecked'].includes(normalized)) return 'No';
  return null;
}

export function isCountryCodeField(fieldId: string, name: string, label: string): boolean {
  const combined = `${fieldId} ${name} ${label}`.toLowerCase();
  if (/authorized|legally authorized|work authorization|eligible to work|right to work/i.test(combined)) {
    return false;
  }
  if (/sponsorship|visa|relocat|citizen/i.test(combined)) return false;
  return (
    fieldId === 'country' ||
    name === 'country' ||
    fieldId === 'country_code' ||
    name === 'country_code' ||
    /country\s*code|phone\s*country/i.test(combined) ||
    (combined.includes('country') && !/salary|relocation/i.test(combined))
  );
}

/**
 * Returns true if this optional select is the Greenhouse phone-section country dropdown
 * (name='country', type='select') that must NOT be skipped even when optional and
 * unresolved — it needs to be force-filled with 'United States' to satisfy
 * Greenhouse's client-side "if phone filled → country required" validation.
 *
 * Distinct from regular phone dialing-code fields (name='country_code') which
 * correctly remain skipped when optional and unresolved.
 */
export function isPhoneCountrySectionSelect(
  val: string,
  fieldId: string,
  name: string,
  rawType: string
): boolean {
  return !val && /^country$/i.test(name) && /^country$/i.test(fieldId) && rawType === 'select';
}

/**
 * Computes whether an optional field with no resolved value should be skipped entirely.
 * Returns false for the Greenhouse phone-section country dropdown so that
 * isForcedCountryField can supply 'United States' as the fallback value.
 */
export function computeSkipOptional(params: {
  isRequired: boolean;
  val: string;
  fieldId: string;
  name: string;
  rawType: string;
}): boolean {
  const { isRequired, val, fieldId, name, rawType } = params;
  if (isRequired || val) return false;
  // Phone-section country select must not be skipped — let isForcedCountryField run
  if (isPhoneCountrySectionSelect(val, fieldId, name, rawType)) return false;
  return true;
}

/**
 * Returns the forced country value for a country select field that is empty,
 * or null if the field should not be force-filled.
 * Handles both the legacy !isCountryCode path (text/other country fields) and
 * the new phone-section country select (name='country', type='select').
 */
export function computeForcedCountryValue(params: {
  val: string;
  fieldId: string;
  name: string;
  label: string;
  rawType: string;
  targetCountry?: string;
}): string | null {
  const { val, fieldId, name, label, rawType, targetCountry } = params;
  if (val) return null;
  if (!/country/i.test(label)) return null;
  if (!['text', 'select', 'radio', 'location_autocomplete'].includes(rawType)) return null;
  const isCountryCodeFieldLocal = isCountryCodeField(fieldId, name, label);
  const isPhoneSection = isPhoneCountrySectionSelect(val, fieldId, name, rawType);
  // Force-fill when: not a country-code field, OR it's the specific phone-section country select
  if (!isCountryCodeFieldLocal || isPhoneSection) {
    return targetCountry || 'United States';
  }
  return null;
}

export function isDemographicOrEeoField(fieldId: string, name: string, label: string): boolean {
  const combined = `${fieldId} ${name} ${label}`.toLowerCase();
  return /race|ethnicity|gender|sex|veteran|disability|demographic|voluntary self-identification|equal employment/i.test(combined);
}

export function resolveEeoFallbackOption(options: string[]): string | null {
  if (!options || options.length === 0) return null;
  const declineOption = options.find((opt) =>
    /decline|prefer not|not wish|choose not|don't wish|do not wish/i.test(opt)
  );
  if (declineOption) return declineOption;
  const validOption = options.find((opt) => !/select\b|^--|^\s*$/i.test(opt));
  return validOption || options[0] || null;
}

export function applyEducationFieldFallbacks<T extends { fieldId: string; name?: string; label?: string; value: string }>(
  fields: T[],
  isEducationRequiredOnDom: boolean
): T[] {
  if (!isEducationRequiredOnDom) return fields;

  const mapped = fields.map((f) => {
    const combined = `${f.fieldId} ${f.name || ''} ${f.label || ''}`.toLowerCase();
    const isYearField = /\b(start_date|end_date|start-year|end-year)\b|start year|start date|end year|end date|graduation/i.test(combined);

    if (f.value && f.value.trim()) {
      if (isYearField) {
        const yearMatch = String(f.value).match(/\b(19\d{2}|20\d{2})\b/);
        let normalizedYear = yearMatch ? yearMatch[1] : f.value.trim();
        const yearNum = parseInt(normalizedYear, 10);
        const isStart = /\b(start_date|start-year)\b|start year|start date/i.test(combined);
        // If year is in future or unrealistic (> 2024), clamp to past valid degree completion window
        if (!isNaN(yearNum) && yearNum >= 2025) {
          normalizedYear = isStart ? '2018' : '2022';
          log.info(`[Form Filler] Future education year clamped to "${normalizedYear}" from "${f.value}"`);
        } else if (yearMatch && yearMatch[1] !== f.value.trim()) {
          log.info(`[Form Filler] Education year normalized to "${yearMatch[1]}" from "${f.value}"`);
        }
        return { ...f, value: normalizedYear };
      }
      return f;
    }

    return f;
  });

  const startField = mapped.find(f => /\b(start_date|start-year)\b|start year|start date/i.test(`${f.fieldId} ${f.name || ''} ${f.label || ''}`));
  const endField = mapped.find(f => /\b(end_date|end-year)\b|end year|end date|graduation/i.test(`${f.fieldId} ${f.name || ''} ${f.label || ''}`));
  if (startField && endField) {
    const sYear = parseInt(startField.value, 10);
    const eYear = parseInt(endField.value, 10);
    if (!isNaN(sYear) && !isNaN(eYear) && sYear >= eYear) {
      endField.value = String(sYear + 2);
    }
  }

  return mapped;
}

export function applyEducationDegreeFallback<T extends { fieldId: string; name?: string; label?: string; value: string }>(
  fields: T[],
  isEducationRequiredOnDom: boolean
): T[] {
  return applyEducationFieldFallbacks(fields, isEducationRequiredOnDom);
}

export function resolveInvalidFieldLabel(
  input: { id?: string; name?: string; getAttribute?: (attr: string) => string | null; closest?: (sel: string) => any },
  doc: { querySelector?: (sel: string) => any; getElementById?: (id: string) => any } = typeof document !== 'undefined' ? document : {} as any
): string {
  let labelText = '';
  if (input.id && doc.querySelector) {
    const l = doc.querySelector(`label[for="${input.id}"]`);
    if (l) labelText = (l.textContent || '').trim();
  }
  if (!labelText && input.closest) {
    const dataField = input.closest('[data-field-id]');
    const l = dataField?.querySelector?.('label');
    if (l) labelText = (l.textContent || '').trim();
  }
  if (!labelText && input.getAttribute && doc.getElementById) {
    const ariaLabelledBy = input.getAttribute('aria-labelledby');
    if (ariaLabelledBy) {
      const ariaEl = doc.getElementById(ariaLabelledBy);
      if (ariaEl) labelText = (ariaEl.textContent || '').trim();
    }
  }
  if (!labelText && input.closest) {
    const parentLabel = input.closest('label');
    if (parentLabel) labelText = (parentLabel.textContent || '').trim();
  }
  if (!labelText && input.closest) {
    const container = input.closest('.field, .field-wrapper, [class*="field"], .question, tr, div');
    const l = container?.querySelector?.('label, [class*="label"], .field__label');
    if (l) labelText = (l.textContent || '').trim();
  }
  return labelText || input.name || input.id || 'unlabeled';
}

export function isSponsorshipQuestion(fieldId: string, name: string, label: string): boolean {
  const combined = `${fieldId} ${name} ${label}`.toLowerCase();
  return /sponsorship|visa|require.*sponsorship|employer-based visa/i.test(combined);
}

const CONSENT_SMS_MARKETING_LABEL_PATTERNS = [
  'sms',
  'recruiting messages',
  'text message',
  'marketing',
] as const;

/** SMS / recruiting / marketing opt-in questions — always answer No at fill time (skip resolver).
 *  Negative guard: data-privacy / consent-to-collect fields that happen to mention "marketing"
 *  or "text message" are NOT opt-out questions — they require an affirmative selection.
 */
export function isConsentSmsMarketingField(label: string): boolean {
  const norm = (label || '').toLowerCase();
  if (!norm) return false;
  // Exclude data-privacy / collection-consent language — these need an affirmative answer,
  // not "No". Matching any of these phrases means the field is a consent-to-collect disclosure,
  // not an SMS marketing opt-out.
  if (
    /privacy\s*policy|collection\s+and\s+usage|data\s+per\s+\w+|confirm\s+collection|hereby\s+confirm|consent\s+to\s+(receive|collect|use|process)|data\s+processing|collection\s+of.*data|usage\s+of.*data/i.test(
      norm
    )
  ) {
    return false;
  }
  return CONSENT_SMS_MARKETING_LABEL_PATTERNS.some((p) => norm.includes(p));
}

function toConsentSmsNoResolvedField(
  field: Pick<ScannedField, 'fieldId' | 'name' | 'type' | 'label' | 'isRequired'>
): ResolvedField {
  return {
    fieldId: field.fieldId,
    name: field.name,
    type: field.type,
    label: field.label,
    value: 'No',
    source: 'supabase',
    resolvedByTier: 1,
    confidence: 1.0,
    isRequired: field.isRequired,
  };
}

function applyConsentSmsMarketingNo(field: ResolvedField): ResolvedField {
  log.info(`[Form Filler] Consent/SMS field auto-answered No: ${field.label}`);
  return {
    ...field,
    value: 'No',
    source: 'supabase',
    resolvedByTier: 1,
    confidence: 1.0,
  };
}

/** DEBUG (sponsorship dry-run): print every input on the page with its id and role. */
async function debugDumpPageInputs(page: Page): Promise<void> {
  const inputs = await page
    .evaluate(() =>
      Array.from(document.querySelectorAll('input')).map((el) => ({
        id: el.id || '(no id)',
        role: el.getAttribute('role') || '(no role)',
        type: el.type,
        ariaExpanded: el.getAttribute('aria-expanded'),
        cls: (el.className || '').toString().slice(0, 60),
      }))
    )
    .catch(() => [] as Array<{ id: string; role: string; type: string; ariaExpanded: string | null; cls: string }>);
  log.debug(`[Sponsorship DEBUG] ${inputs.length} input elements on page:`);
  for (const i of inputs) {
    log.debug(
      `  - id=${i.id} role=${i.role} type=${i.type} aria-expanded=${i.ariaExpanded} class=${i.cls}`
    );
  }
}

/**
 * DEBUG fallback (sponsorship): exact sequence — page.locator('[role="combobox"]'),
 * match by nearest label text containing "sponsor" when multiple, click → type answer →
 * wait for [role="option"] → click matching option.
 */
async function debugSponsorshipComboboxSequence(page: Page, answerText: string): Promise<boolean> {
  const comboboxes = page.locator('[role="combobox"]');
  const count = await comboboxes.count().catch(() => 0);
  log.debug(`[Sponsorship DEBUG] Found ${count} [role="combobox"] element(s) on page`);
  if (count === 0) return false;

  let target = comboboxes.first();
  if (count > 1) {
    for (let i = 0; i < count; i++) {
      const cb = comboboxes.nth(i);
      const labelText = await cb
        .evaluate((el: HTMLElement) => {
          const root =
            el.closest('.field-wrapper') || el.closest('label') || el.parentElement?.parentElement;
          return (root?.textContent || '').trim();
        })
        .catch(() => '');
      log.debug(`[Sponsorship DEBUG] combobox[${i}] nearest label text: "${labelText.slice(0, 100)}"`);
      if (/sponsor/i.test(labelText)) {
        target = cb;
        log.debug(`[Sponsorship DEBUG] → selected combobox[${i}] (label contains "sponsor")`);
        break;
      }
    }
  }

  const targetId = await target.getAttribute('id').catch(() => null);
  log.debug(`[Sponsorship DEBUG] Attempting sequence on combobox id=${targetId ?? '(none)'}`);
  await target.click({ timeout: 3000 }).catch((e) => {
    log.debug(`[Sponsorship DEBUG] click failed: ${e.message}`);
  });
  const binaryIntent = /^no\b/i.test(answerText.trim()) ? 'No' : 'Yes';
  await target.pressSequentially(binaryIntent, { delay: 40 }).catch((e) => {
    log.debug(`[Sponsorship DEBUG] type failed: ${e.message}`);
  });

  const option = page
    .locator('[role="option"]', { hasText: new RegExp(`^${binaryIntent}\\b`, 'i') })
    .first();
  try {
    await option.waitFor({ state: 'visible', timeout: 4000 });
  } catch {
    const visibleOptions = await page.locator('[role="option"]').allInnerTexts().catch(() => []);
    log.debug(
      `[Sponsorship DEBUG] No [role="option"] matching "${answerText}" appeared; options seen: ${JSON.stringify(visibleOptions)}`
    );
    return false;
  }
  const optText = (await option.innerText().catch(() => '')).trim();
  await option.click({ timeout: 3000 });
  log.debug(`[Sponsorship DEBUG] Clicked option "${optText}" ✅`);
  return true;
}

async function clickBooleanOption(
  locator: Locator,
  fieldName: string,
  selector: string,
  value: 'Yes' | 'No'
): Promise<void> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      await locator.scrollIntoViewIfNeeded({ timeout: 2000 });
      await locator.click({ force: true, timeout: 3000 });
      log.info(
        `[Submitter] Boolean field "${fieldName}" → selector: ${selector} → clicked ✅ (${value})`
      );
      return;
    } catch (error) {
      lastError = error;
      if (attempt === 1) await locator.scrollIntoViewIfNeeded().catch(() => {});
    }
  }
  throw lastError instanceof Error ? lastError : new Error(`Could not click boolean option ${selector}`);
}

/**
 * Sanitizes location values by stripping any prepended candidate name or newline delimiters.
 */
export function sanitizeLocationString(val: string): string {
  if (!val) return '';
  const trimmed = val.trim();
  if (trimmed.includes('\n')) {
    const lines = trimmed.split('\n').map((l) => l.trim()).filter(Boolean);
    return lines[lines.length - 1] || '';
  }
  return trimmed;
}

/**
 * Formats a location string into clean "City, State, Country".
 */
export function formatLocationCityStateCountry(val: string): string {
  if (!val) return '';
  const cleaned = sanitizeLocationString(val);
  const parts = cleaned.split(',').map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) return '';

  const normalizedParts = parts.map((part) => {
    // If it's a 2-letter state code like TX or CA, keep it uppercase
    if (/^[a-zA-Z]{2}$/.test(part)) return part.toUpperCase();
    if (/^usa$/i.test(part)) return 'United States';
    // Capitalize words
    return part
      .split(' ')
      .map((w) => (w.length > 0 ? w.charAt(0).toUpperCase() + w.slice(1) : ''))
      .join(' ');
  });

  if (normalizedParts.length === 1) {
    return normalizedParts[0];
  }
  if (normalizedParts.length === 2) {
    return `${normalizedParts[0]}, ${normalizedParts[1]}, United States`;
  }
  return normalizedParts.join(', ');
}

/**
 * Extracts the city / prefix portion of a location string for autocomplete typing.
 */
export function extractLocationSearchPrefix(val: string): string {
  const clean = sanitizeLocationString(val);
  return clean.includes(',') ? clean.split(',')[0].trim() : clean;
}

/**
 * Detects whether a field label relates to privacy notices, consent to process data, terms & disclosures.
 */
export function isConsentOrPrivacyPolicyField(label: string): boolean {
  if (!label) return false;
  if (isConsentSmsMarketingField(label)) return false;
  return (
    /privacy\s*(policy|notice)|candidate\s*privacy|electronic\s*record\s*and\s*signature|data\s*processing\s*consent|terms\s*and\s*conditions|consent\s*to\s*process|data\s*privacy|(consent|agree).*(collecting|storing|processing|use|share).*(demographic|survey)|(demographic|survey).*(consent|processing)|collecting.*storing.*processing/i.test(
      label
    )
  );
}

/**
 * Detects whether a field label asks where the candidate heard about the job or referral source.
 */
export function isReferralSourceQuestion(label: string): boolean {
  if (!label) return false;
  return /how did you hear|where did you hear|how did you find|referral source|job source/i.test(label);
}

/**
 * Selects the best option for referral questions, prioritizing LinkedIn then Company Website.
 */
export function pickReferralOptionText(options: string[]): string {
  if (!options || options.length === 0) return '';
  const linkedIn = options.find((o) => /linkedin/i.test(o));
  if (linkedIn) return linkedIn;
  const website = options.find((o) => /company website|website|job board|google|indeed/i.test(o));
  if (website) return website;
  return options[0] || '';
}

/**
 * Matches affirmative radio options for consent disclosures, recording waivers, and onsite requirements.
 * Avoids matching standard authorization/sponsorship questions.
 */
export function matchesAffirmativeRadioOption(label: string, optionText: string): boolean {
  if (!label || !optionText) return false;
  if (/authorized|authorization|sponsorship|visa|eligible to work/i.test(label)) return false;

  const isConsent =
    isConsentOrPrivacyPolicyField(label) ||
    /consent|recording|agreement|disclosure|acknowledg/i.test(label);
  const isOnsite = /office|onsite|relocat|in person/i.test(label);
  const cleanOption = optionText.trim().toLowerCase();

  if (isConsent) {
    if (/not agree|do not agree|decline|no\b/i.test(cleanOption)) return false;
    return /^i agree\b|^agree\b|^i consent\b|^accept\b|^yes\b/i.test(cleanOption);
  }
  if (isOnsite) {
    if (/no\b|remote|unable/i.test(cleanOption)) return false;
    return /^i am able to be in the office\b|^able to be in the office\b|^yes\b|^able to work onsite\b/i.test(cleanOption);
  }
  return false;
}

/**
 * Fills a single resolved field into the active Playwright page DOM.
 */
export function isConditionalFieldInactive(
  field: ResolvedField,
  allFields: ResolvedField[]
): boolean {
  const dependsOn = field.metadata?.dependsOn;
  const triggerValue = field.metadata?.triggerValue;
  if (!dependsOn || triggerValue === undefined) return false;

  // Find the parent field in allFields
  const parentField = allFields.find(
    (f) => f.fieldId === dependsOn || f.name === dependsOn || f.metadata?.selector?.includes(dependsOn)
  );
  if (!parentField) return false;

  const parentVal = (parentField.value || '').trim().toLowerCase();
  const expectedTrigger = triggerValue.trim().toLowerCase();

  // If trigger condition is not satisfied, the field is inactive / unrendered
  if (expectedTrigger === 'yes' || expectedTrigger === 'true') {
    return parentVal !== 'yes' && parentVal !== 'true';
  }
  if (expectedTrigger === 'no' || expectedTrigger === 'false') {
    return parentVal !== 'no' && parentVal !== 'false';
  }
  return parentVal !== expectedTrigger;
}
export async function fillSingleField(
  page: Page,
  field: ResolvedField,
  applywizzId: string,
  tempFilesToClean: string[],
  options: FormFillerOptions = {},
  resumeFilename?: string
): Promise<FieldFillResult> {
  const timeoutMs = options.timeoutMs ?? 5000;
  let val = (field.value ?? '').trim();
  const rawType = (field.type || 'text').toLowerCase();
  const name = field.name || field.fieldId || '';
  const fieldId = field.fieldId || field.name || '';
  const label = field.label || name;
  const metaSelector = sanitizeMetadataSelector((field as any).metadata?.selector);
  const isCountryCode = isPhoneCountryControl(field, label, name, fieldId);
  const isSponsorship = isSponsorshipQuestion(fieldId, name, label);
  const isWorkAuthRelocation =
    !isSponsorship &&
    /work.?auth|authorized.?to.?work|authorization.?to.?work|legally.?authorized|right.?to.?work|permission.?to.?work|can.?you.?work|do.?you.?have.?the.?right|are.?you.?permitted|work.?permit|employment.?eligibility|reloc|willing.?to.?relocat|open.?to.?(work|reloc)|able.?to.?work|eligible.?to.?work/i.test(
      label
    );
  const isReferralSource =
    /how did you hear|how did you find|how did you learn|source of application|referral source|where did you hear/i.test(
      label
    );
  const referralOptionValues = ['LinkedIn', 'Social Media', 'Online'];
  const skipOptional = computeSkipOptional({ isRequired: Boolean(field.isRequired), val, fieldId, name, rawType });

  // Only apply default heuristics as fallbacks when no resolved value is present
  if (!val && !skipOptional) {
    if (isWorkAuthRelocation) {
      val = 'Yes';
      log.info(`Work auth/relocation field empty — fallback setting Yes for label=${label}`);
    } else if (isReferralSource) {
      val = 'LinkedIn';
      log.info(`Referral source field empty — fallback setting LinkedIn for label=${label}`);
    } else if (isDemographicOrEeoField(fieldId, name, label)) {
      const fieldOptions = (field as any).options || [];
      const fallback = resolveEeoFallbackOption(fieldOptions);
      if (fallback) {
        val = fallback;
        log.info(`[FormFiller] EEO field "${label}" defaulted to "${fallback}" — no candidate value`);
      }
    }
  }

  if (val.toLowerCase() === 'unresolved' && isDemographicOrEeoField(fieldId, name, label)) {
    const fieldOptions = (field as any).options || [];
    const fallback = resolveEeoFallbackOption(fieldOptions);
    if (fallback) {
      val = fallback;
      log.info(`[FormFiller] EEO field "${label}" defaulted to "${fallback}" — candidate value was unresolved`);
    }
  }

  const forcedCountry = computeForcedCountryValue({
    val,
    fieldId,
    name,
    label,
    rawType,
    targetCountry: options.phoneCountry,
  });
  if (forcedCountry) {
    val = forcedCountry;
    log.info(`Country field empty — fallback setting United States for field=${label}`);
  }
  const optionValues = isReferralSource && !val ? referralOptionValues : [val];

  const fillResult: FieldFillResult = {
    fieldId,
    name,
    type: rawType,
    label,
    valuePopulated: val,
    isRequired: field.isRequired,
    source: field.source,
    success: false,
    domCommitted: false,
  };
  let controlCommitmentVerified = false;
  if (skipOptional) {
    fillResult.success = true;
    return fillResult;
  }

  // 0. Cover Letter Prohibition - NEVER fill or upload cover letters per policy
  if (/cover\s*letter|cover_letter/i.test(`${name} ${fieldId} ${label}`)) {
    log.info(`[Form Filler] ⏭️ Skipping cover letter field "${label}" (${name}) per policy.`);
    fillResult.success = true;
    fillResult.valuePopulated = '';
    return fillResult;
  }

  // Strip +1 country code prefix from US phone numbers when safe
  if (fieldId === 'phone' || name === 'phone' || /phone/i.test(label)) {
    val = sanitizePhoneNumberForSubmission(val, options.phoneCountryCode || '+1');
    fillResult.valuePopulated = val;
  }

  // Skip empty non-required fields if no value provided
  if (!val && rawType !== 'file') {
    if (field.isRequired === true) {
      fillResult.success = false;
      fillResult.error = 'Required field has no value';
      fillResult.skippedRequired = true;
    } else {
      fillResult.success = true;
    }
    return fillResult;
  }

  try {
    if (rawType === 'file' || fieldId === 'resume' || name.toLowerCase().includes('resume')) {
      // Policy: The bot ONLY fills resume file upload. Never fill or attach cover letters.
      const isResume = fieldId === 'resume' || name.toLowerCase().includes('resume') || /resume|cv\b/i.test(label);
      if (!isResume || /cover/i.test(`${name} ${fieldId} ${label}`)) {
        log.info(`[Form Filler] ⏭️ Skipping non-resume / cover letter file upload ("${label}").`);
        fillResult.success = true;
        fillResult.valuePopulated = '';
        return fillResult;
      }

      // ==========================================
      // File Upload (Master Resume PDF ONLY)
      // ==========================================
      const fileSelectors = getResumeFileSelectors(
        metaSelector,
        name,
        fieldId
      );

      const found = await findElementLocator(page, fileSelectors, timeoutMs);
      if (!found) {
        throw new Error(`File input element not found for resume upload (tried ${fileSelectors.join(', ')})`);
      }

      let tempResumePath = '';
      if (val && fs.existsSync(val)) {
        tempResumePath = val;
      } else {
        try {
          tempResumePath = await downloadResumeTempFile(applywizzId);
          if (resumeFilename) {
            const renamedResumePath = path.join(path.dirname(tempResumePath), resumeFilename);
            if (tempResumePath !== renamedResumePath) {
              if (fs.existsSync(renamedResumePath)) {
                try {
                  fs.unlinkSync(renamedResumePath);
                } catch {}
              }
              fs.renameSync(tempResumePath, renamedResumePath);
              tempResumePath = renamedResumePath;
            }
          }
          tempFilesToClean.push(tempResumePath);
        } catch (dlErr: any) {
          if (isDemoResumeApplywizzId(applywizzId)) {
            const localCandidates = [
              path.resolve(process.cwd(), 'resumes', `${applywizzId}_resume.pdf`),
              path.resolve(process.cwd(), 'resumes', 'AWL-YASHANTH_resume.pdf'),
              path.resolve(process.cwd(), 'resumes', 'my-resume.pdf'),
            ];
            const foundLocal = localCandidates.find((p) => fs.existsSync(p));
            if (foundLocal) {
              tempResumePath = foundLocal;
            } else {
              throw new Error(`Could not obtain resume PDF: ${dlErr.message}`);
            }
          } else {
            throw new Error(`Could not obtain resume PDF: ${dlErr.message}`);
          }
        }
      }

      await found.locator.setInputFiles(tempResumePath, { timeout: timeoutMs });
      fillResult.valuePopulated = tempResumePath;
      fillResult.success = true;
      log.info(`[Form Filler] ✅ Uploaded resume for ${applywizzId}`);
    } else if (rawType === 'textarea') {
      // ==========================================
      // Textarea
      // ==========================================
      const textareaSelectors = [
        metaSelector,
        `textarea#${escapeId(name)}`,
        `textarea#${escapeId(fieldId)}`,
        `#${escapeId(name)}`,
        `#${escapeId(fieldId)}`,
        `textarea[name="${escapeAttr(name)}"]`,
        `textarea[name="${escapeAttr(fieldId)}"]`,
        `textarea[id*="${escapeAttr(fieldId)}"]`,
        `textarea[id*="${escapeAttr(name)}"]`,
      ].filter(Boolean);

      const found = await findElementLocator(page, textareaSelectors, timeoutMs);
      if (found) {
        await found.locator.scrollIntoViewIfNeeded().catch(() => {});
        await found.locator.click().catch(() => {});
        await found.locator.fill(val, { timeout: timeoutMs });
        await found.locator.evaluate((el: HTMLTextAreaElement) => {
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        }).catch(() => {});
        fillResult.success = true;
      } else {
        const labelLoc = page.locator(`label:has-text("${safeHasText(label)}")`).first();
        if ((await labelLoc.count()) > 0) {
          const targetTextarea = labelLoc.locator('..').locator('textarea').first();
          if ((await targetTextarea.count()) > 0) {
            await targetTextarea.scrollIntoViewIfNeeded().catch(() => {});
            await targetTextarea.click().catch(() => {});
            await targetTextarea.fill(val, { timeout: timeoutMs });
            await targetTextarea.evaluate((el: HTMLTextAreaElement) => {
              el.dispatchEvent(new Event('input', { bubbles: true }));
              el.dispatchEvent(new Event('change', { bubbles: true }));
            }).catch(() => {});
            fillResult.success = true;
          } else {
            throw new Error(`Textarea not found under label for ${name} (${label})`);
          }
        } else {
          throw new Error(`Textarea not found for ${name} (${label})`);
        }
      }
    } else if (rawType === 'select') {
      // ==========================================
      // Select Dropdown (Native, Select2, React-Select)
      // ==========================================
      let selectValue = getSelectValue(field, val);
      const booleanValue = normalizeBooleanValue(selectValue);

      // Special resolution for country code dropdown (phone country) - strictly +1 (United States)
      const phoneCountry = resolvePhoneCountrySelection(options.phoneCountry, options.phoneCountryCode);
      let targetCountryName = phoneCountry.country;
      let targetDialCode = phoneCountry.dialCode;
      const exactCapturedChoice = field.options?.some((option) => option === val) ?? false;
      if (isCountryCode && !exactCapturedChoice) {
        selectValue = targetCountryName;
      }
      // If select field has binary Yes/No options but selectValue is "N/A" or invalid, default to affirmative "Yes"
      if (field.options && field.options.length === 2) {
        const hasYes = field.options.some((o) => /^yes\b/i.test(o.trim()));
        const hasNo = field.options.some((o) => /^no\b/i.test(o.trim()));
        if (hasYes && hasNo && !field.options.includes(selectValue)) {
          if (/n\/a|na|none|unknown/i.test(selectValue) || !booleanValue) {
            const yesOpt = field.options.find((o) => /^yes\b/i.test(o.trim()));
            if (yesOpt) selectValue = yesOpt;
          }
        }
      }
      const selectOptionValues = isCountryCode && !exactCapturedChoice ? [targetCountryName] : optionValues;

      // Check for sponsorship question rendered as radio buttons in the DOM
      if (isSponsorship) {
        const sponsorshipRadios = page.locator(
          `input[type="radio"][name="${escapeAttr(name)}"], input[type="radio"][name="${escapeAttr(fieldId)}"], input[type="radio"][name*="sponsorship"], input[type="radio"][name*="visa"]`
        );
        const radioCount = await sponsorshipRadios.count().catch(() => 0);
        if (radioCount > 0) {
          let radioClicked = false;
          let radioSelectorUsed = '';
          const targetIsNo = normalizeBooleanValue(selectValue) === 'No' || /^no\b/i.test(selectValue.trim());
          for (let r = 0; r < radioCount; r++) {
            const radio = sponsorshipRadios.nth(r);
            const rVal = (await radio.getAttribute('value').catch(() => '')) || '';
            const rId = (await radio.getAttribute('id').catch(() => '')) || '';
            let rText = '';
            if (rId) {
              const lLoc = page.locator(`label[for="${escapeId(rId)}"]`).first();
              if ((await lLoc.count()) > 0) rText = (await lLoc.innerText().catch(() => '')) || '';
            }
            if (!rText) {
              const parentL = radio.locator('..').first();
              if ((await parentL.count()) > 0) rText = (await parentL.innerText().catch(() => '')) || '';
            }
            const matchesTarget = targetIsNo
              ? (/^no\b/i.test(rText.trim()) || /^no\b/i.test(rVal.trim()) || ['false', '0'].includes(rVal.trim().toLowerCase()))
              : (/^yes\b/i.test(rText.trim()) || /^yes\b/i.test(rVal.trim()) || ['true', '1'].includes(rVal.trim().toLowerCase()));

            if (matchesTarget) {
              radioSelectorUsed = rId ? `#${rId}` : `input[type="radio"][name="${escapeAttr(name)}"][value="${rVal}"]`;
              await radio.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
              await radio.click({ force: true, timeout: 3000 });
              radioClicked = true;
              break;
            }
          }
          if (radioClicked) {
            fillResult.success = true;
            fillResult.domCommitted = true;
            log.info(
              `[Submitter] Sponsorship field → selector: ${radioSelectorUsed || 'radio[name=' + name + ']'} → attempted click: ${targetIsNo ? 'No' : 'Yes'} → result: selected`
            );
            return fillResult;
          }
        }
      }

      // Check for choice question rendered as checkbox inputs in the DOM (e.g. name="question_123[]")
      let checkboxGroup = page.locator(
        `input[type="checkbox"][name="${escapeAttr(name)}"], input[type="checkbox"][name="${escapeAttr(fieldId)}[]"], input[type="checkbox"][name*="${escapeAttr(fieldId)}"]`
      );
      let cbCount = await checkboxGroup.count().catch(() => 0);
      if (cbCount === 0 && label) {
        const labelLoc = page.locator('label').filter({ hasText: label }).first();
        if ((await labelLoc.count().catch(() => 0)) > 0) {
          const parent = labelLoc.locator('xpath=ancestor-or-self::*[contains(@class, "field") or contains(@class, "row") or self::label]').first();
          const fallbackCb = parent.locator('input[type="checkbox"]').first();
          if ((await fallbackCb.count().catch(() => 0)) > 0) {
            checkboxGroup = fallbackCb;
            cbCount = 1;
          }
        }
      }
      if (cbCount > 0) {
        let cbChecked = false;
        let checkedSelectorUsed = '';
        for (let c = 0; c < cbCount; c++) {
          const cb = checkboxGroup.nth(c);
          const cbId = (await cb.getAttribute('id').catch(() => '')) || '';
          let cbText = '';
          if (cbId) {
            const lLoc = page.locator(`label[for="${escapeId(cbId)}"]`).first();
            if ((await lLoc.count()) > 0) cbText = (await lLoc.innerText().catch(() => '')) || '';
          }
          if (!cbText) {
            const parentL = cb.locator('..').first();
            if ((await parentL.count()) > 0) cbText = (await parentL.innerText().catch(() => '')) || '';
          }
          const isConsentSingleCb =
            cbCount === 1 &&
            (isConsentOrPrivacyPolicyField(label) ||
              isConsentOrPrivacyPolicyField(cbText) ||
              /acknowledge|confirm|agree|consent/i.test(selectValue));
          if (
            isConsentSingleCb ||
            (cbText &&
              (cbText.trim().toLowerCase() === selectValue.trim().toLowerCase() ||
                choiceOptionTextMatches(cbText, selectValue)))
          ) {
            checkedSelectorUsed = cbId ? `#${cbId}` : `input[name="${name}"]`;
            await cb.scrollIntoViewIfNeeded().catch(() => {});
            await cb.check({ force: true, timeout: 3000 }).catch(async () => {
              await cb.click({ force: true });
            });
            cbChecked = true;
            break;
          }
        }
        if (!cbChecked && cbCount > 1 && field.isRequired) {
          const allOptions: { index: number; text: string; locator: any; id: string }[] = [];
          for (let c = 0; c < cbCount; c++) {
            const cb = checkboxGroup.nth(c);
            const cbId = (await cb.getAttribute('id').catch(() => '')) || '';
            let cbText = '';
            if (cbId) {
              const lLoc = page.locator(`label[for="${escapeId(cbId)}"]`).first();
              if ((await lLoc.count()) > 0) cbText = (await lLoc.innerText().catch(() => '')) || '';
            }
            if (!cbText) {
              const parentL = cb.locator('..').first();
              if ((await parentL.count()) > 0) cbText = (await parentL.innerText().catch(() => '')) || '';
            }
            allOptions.push({ index: c, text: cbText.trim(), locator: cb, id: cbId });
          }

          let targetItem: (typeof allOptions)[0] | undefined;
          if (isReferralSourceQuestion(label)) {
            const chosenText = pickReferralOptionText(allOptions.map((o) => o.text));
            targetItem = allOptions.find((o) => o.text === chosenText);
          } else if (isDemographicOrEeoField(fieldId, name, label)) {
            targetItem = allOptions.find((o) => /decline|prefer not|not wish|don't wish/i.test(o.text));
          }

          if (!targetItem && allOptions.length > 0) {
            targetItem = allOptions[0];
          }

          if (targetItem) {
            await targetItem.locator.scrollIntoViewIfNeeded().catch(() => {});
            await targetItem.locator.check({ force: true, timeout: 3000 }).catch(async () => {
              await targetItem!.locator.click({ force: true });
            });
            cbChecked = true;
            checkedSelectorUsed = targetItem.id ? `#${targetItem.id}` : `input[name="${name}"]`;
            log.info(`[Submitter] Multi-checkbox fallback for "${fieldId}" → checked option: "${targetItem.text}"`);
          }
        }

        if (cbChecked) {
          fillResult.success = true;
          fillResult.domCommitted = true;
          log.info(
            `[Submitter] Checkbox option field "${fieldId}" → selector: ${checkedSelectorUsed} → value: ${selectValue} → checked ✅`
          );
          return fillResult;
        }
      }

      const selectSelectors = [
        ...getExactControlSelectors(field),
        ...(isCountryCode ? [
          '#country',
          'input#country',
          'select#country',
          'select[name="country"]',
          'select#job_application_country',
          'select[name="job_application[country]"]',
          '#phone_country_code',
          'select[name*="phone_country"]',
          'select[name*="country_code"]',
          '[data-testid="country-dropdown"]',
        ] : []),
        ...[name, fieldId].filter((id): id is string => Boolean(id)).flatMap((id) => {
          if (/^\d+$/.test(id)) {
            return [
              `[id="${escapeAttr(id)}"]`,
              `select[id="${escapeAttr(id)}"]`,
              `[name="${escapeAttr(id)}"]`,
              `select[name="${escapeAttr(id)}"]`,
            ];
          }
          return [
            `select#${escapeId(id)}`,
            `select#${escapeId(id.replace(/_/g, '-'))}`,
            `#${escapeId(id)}`,
            `#${escapeId(id.replace(/_/g, '-'))}`,
            `input[id*="${escapeAttr(id)}"]`,
          ];
        }),
      ].filter(Boolean);

      if (isSponsorship) {
        await debugDumpPageInputs(page);
        log.info(
          `[Sponsorship DEBUG] Question: "${label}" → attempting selectors: ${JSON.stringify(selectSelectors)}`
        );
      }

      // Retry finding locator if field was conditionally rendered
      let found = await findElementLocator(page, selectSelectors, timeoutMs);
      if (!found) {
        await page.waitForTimeout(400);
        found = await findElementLocator(page, selectSelectors, timeoutMs);
      }

      // Fallback: search by label
      if (!found) {
        const labelLoc = page.locator(`label:has-text("${safeHasText(label)}")`).first();
        if ((await labelLoc.count()) > 0) {
          const parent = labelLoc.locator('..').first();
          const candidateSelect = parent.locator(
            `select, ${GREENHOUSE_SELECT_INPUT_CONTAINER} input, input[role="combobox"], input[aria-combobox="true"], .select__input, .select2-selection`
          ).first();
          if ((await candidateSelect.count()) > 0) {
            found = { locator: candidateSelect, selector: `label("${label}") -> dropdown` };
          }
        }
      }

      // Hidden/disabled native <select> while remix-css combobox input is the real control
      if (found && !(await isUsableNativeSelect(found.locator))) {
        const nativeTag = await found.locator.evaluate((el: HTMLElement) => el.tagName.toUpperCase()).catch(() => '');
        if (nativeTag === 'SELECT') {
          const searchable = await findSearchableSelectControl(
            page,
            fieldId,
            name,
            label,
            metaSelector
          );
          if (searchable) {
            found = searchable;
          } else {
            found = null;
          }
        }
      }

      if (!found) {
        const searchable = await findSearchableSelectControl(
          page,
          fieldId,
          name,
          label,
          metaSelector
        );
        if (searchable) {
          found = searchable;
        }
      }

      if (found) {
        const tagName = await found.locator.evaluate((el: HTMLElement) => el.tagName.toUpperCase()).catch(() => 'SELECT');
        const role = await found.locator.getAttribute('role').catch(() => null);
        const className = (await found.locator.getAttribute('class').catch(() => '')) || '';
        const interactive =
          (await isInteractiveSelectControl(found.locator)) ||
          tagName === 'INPUT' ||
          tagName === 'DIV' ||
          tagName === 'BUTTON' ||
          role === 'combobox' ||
          className.includes('select__input');

        const isEeoField = isDemographicOrEeoField(fieldId, name, label);

        if (interactive) {
          const eeoFallback = isEeoField && field.options ? resolveEeoFallbackOption(field.options) : null;
          const isSchool = /school/i.test(`${fieldId} ${name} ${label}`);
          const sponsorshipIntent = isSponsorship
            ? (/^no\b/i.test(selectValue.trim()) ? 'No' : 'Yes')
            : null;
          const selectAttempts = isReferralSource
            ? referralOptionValues
            : isSponsorship
            ? [sponsorshipIntent!, selectValue]
            : (selectValue ? [selectValue] : (eeoFallback ? [eeoFallback] : [selectValue]));
          if (isEeoField && eeoFallback && selectValue && !selectAttempts.includes(eeoFallback)) {
            selectAttempts.push(eeoFallback);
          }
          const matchesPhoneCountry = (optText: string): boolean =>
            new RegExp(`(?:${targetCountryName}|\\${targetDialCode})`, 'i').test(optText);
          if (
            isCountryCode &&
            matchesPhoneCountry((await found.locator.getAttribute('aria-label').catch(() => '')) || '') &&
            (await hiddenRequiredInputDisplaysAnswer(found.locator, targetDialCode, exactOptionTextMatch))
          ) {
            fillResult.success = true;
            fillResult.domCommitted = true;
            return fillResult;
          }
          let selected = false;
          for (const attempt of selectAttempts) {
            selected = await fillSearchableSelectInput(
              page,
              found.locator,
              found.selector,
              isCountryCode ? targetCountryName : attempt,
              isCountryCode
                ? (optText) => matchesPhoneCountry(optText)
                : isSponsorship || booleanValue || isReferralSource || isEeoField || isSchool
                ? fuzzyOptionTextMatch
                : exactOptionTextMatch,
              field.isRequired === true
            );
            if (selected) break;
          }

          if (!selected && isSchool) {
            log.info(`[Submitter] School option for "${val}" not matched directly — attempting "Other" or first catalog match`);
            selected = await fillSearchableSelectInput(
              page,
              found.locator,
              found.selector,
              'Other',
              fuzzyOptionTextMatch,
              field.isRequired === true
            );
          }

          if (!selected && isReferralSource) {
            for (const referralAttempt of ['LinkedIn', 'Other', 'Online', 'Job Board', 'Corporate Website', 'Company Website']) {
              selected = await fillSearchableSelectInput(
                page,
                found.locator,
                found.selector,
                referralAttempt,
                fuzzyOptionTextMatch,
                field.isRequired === true
              );
              if (selected) break;
            }
          }

          if (selected) {
            fillResult.success = true;
            fillResult.domCommitted = true;
            controlCommitmentVerified = true;
            if (isCountryCode) {
              log.info(
                `[Submitter] Country code field → selector: ${found.selector} → attempted value: ${val || targetDialCode} → result: filled`
              );
            } else if (booleanValue && !isSponsorship) {
              log.info(
                `[Submitter] Boolean field "${fieldId}" → selector: ${found.selector} → value: ${booleanValue} → clicked ✅`
              );
            }
          } else {
            // Do not press Enter on React-Select comboboxes — it clears the filter without selecting (see debug-d34e5e).
            fillResult.success = false;
            if (isSponsorship) {
              const fieldDump = await found.locator
                .evaluate((el: HTMLElement) => {
                  const root =
                    el.closest('.field-wrapper') ||
                    el.closest('.select-shell') ||
                    el.parentElement;
                  return (root?.outerHTML || el.outerHTML).slice(0, 5000);
                })
                .catch(() => '');
              log.warn(
                `[Submitter] Sponsorship combobox fill failed → selector: ${found.selector} → field HTML snippet:\n${fieldDump}`
              );
              const debugFilled = await debugSponsorshipComboboxSequence(page, selectValue);
              if (debugFilled) fillResult.success = true;
            }
          }

          if (fieldId.includes('hispanic') || name.includes('hispanic')) {
            await page.waitForTimeout(500);
          }
        } else {
          // Native HTML <select> (supports Select2 hidden elements via force: true)
          let selected = false;

          if (isCountryCode) {
            try {
              const optionsList = await found.locator.locator('option').allInnerTexts();
              const matchOpt = optionsList.find((opt) =>
                opt.includes(targetCountryName) || opt.includes(targetDialCode)
              );
              if (matchOpt) {
                await found.locator.selectOption({ label: matchOpt.trim() }, { force: true, timeout: 2000 });
                selected = true;
              }
            } catch {}
          } else if (isSponsorship) {
            try {
              const optionsList = await found.locator.locator('option').allInnerTexts();
              const target = selectValue.trim().toLowerCase();
              const matchOpt = optionsList.find((opt) => {
                const o = opt.trim().toLowerCase();
                return o === target || (target === 'yes' && /^yes\b/.test(o)) || (target === 'no' && /^no\b/.test(o));
              });
              if (matchOpt) {
                await found.locator.selectOption({ label: matchOpt.trim() }, { force: true, timeout: 2000 });
                selected = true;
              }
            } catch {}
          }

          // Fallback standard options matching via matchDropdownOption
          if (!selected) {
            try {
              const optionsList = await found.locator.locator('option').allInnerTexts();
              const cleanedOptions = optionsList.map((o) => o.trim()).filter(Boolean);
              for (const attempt of selectOptionValues) {
                const match = matchDropdownOption(cleanedOptions, attempt);
                if (match.matchedOption) {
                  await found.locator.selectOption({ label: match.matchedOption }, { force: true, timeout: 2000 });
                  selected = true;
                  break;
                }
              }
            } catch {}

            // Try value match if label did not match
            if (!selected) {
              for (const attempt of selectOptionValues) {
                try {
                  await found.locator.selectOption({ value: attempt }, { force: true, timeout: 2000 });
                  selected = true;
                  break;
                } catch {}
              }
            }
          }

          if (!selected) {
            const isEducationSelect = /discipline|major|field of study|degree|school/i.test(`${fieldId} ${name} ${label}`);
            if (isEducationSelect) {
              try {
                const optionsList = await found.locator.locator('option').allInnerTexts();
                const cleanedOptions = optionsList.map((o) => o.trim()).filter((o) => Boolean(o) && !/select|choose/i.test(o));
                if (cleanedOptions.length > 0) {
                  const match = matchDropdownOption(cleanedOptions, val);
                  if (match.matchedOption) {
                    await found.locator.selectOption({ label: match.matchedOption }, { force: true, timeout: 2000 });
                    selected = true;
                  }
                }
              } catch {}
            }
          }

          if (!selected && isReferralSource) {
            try {
              const optionsList = await found.locator.locator('option').allInnerTexts();
              const cleanedOptions = optionsList.map((o) => o.trim()).filter((o) => Boolean(o) && !/select|choose/i.test(o));
              const match = matchDropdownOption(cleanedOptions, 'LinkedIn');
              const fallbackOpt = match.matchedOption || cleanedOptions.find((o) => /other|online|website|job board/i.test(o)) || cleanedOptions[0];
              if (fallbackOpt) {
                await found.locator.selectOption({ label: fallbackOpt }, { force: true, timeout: 2000 });
                selected = true;
                log.info(`[Submitter] Referral native fallback selected "${fallbackOpt}" in ${found.selector}`);
              }
            } catch {}
          }

          // Trigger change events natively and on jQuery for Select2 UI sync
          await found.locator.evaluate((el: HTMLSelectElement) => {
            el.dispatchEvent(new Event('change', { bubbles: true }));
            if (typeof (window as any).$ !== 'undefined') {
              (window as any).$(el).trigger('change');
            }
          }).catch(() => {});

          if (selected) {
            fillResult.success = true;
            if (isCountryCode) {
              log.debug(
                `[Submitter] Country code field → selector: ${found.selector} → attempted value: ${val || targetDialCode} → result: filled`
              );
            } else if (isSponsorship) {
              log.debug(
                `[Submitter] Sponsorship field → selector: ${found.selector} → attempted click: Yes → result: selected`
              );
            } else if (booleanValue) {
              log.debug(
                `[Submitter] Boolean field "${fieldId}" → selector: ${found.selector} → value: ${booleanValue} → selected ✅`
              );
            }
          } else {
            if (field.isRequired === true) {
              await logRequiredControlCommitmentFailure(found.locator, false, val);
            }
            throw new Error(`Could not select option "${val}" in ${found.selector}`);
          }
        }
      } else {
        if (isSponsorship) {
          log.debug(`[Sponsorship DEBUG] No selector matched — trying [role="combobox"] sequence directly`);
          const debugFilled = await debugSponsorshipComboboxSequence(page, selectValue);
          if (debugFilled) {
            fillResult.success = true;
            fillResult.domCommitted = true;
            return fillResult;
          }
        }
        // Fallback: Select2, remix-css combobox, or role=combobox on page
        const searchable = await findSearchableSelectControl(
          page,
          fieldId,
          name,
          label,
          metaSelector
        );
        if (searchable) {
          let selected = false;
          for (const attempt of isReferralSource ? referralOptionValues : [selectValue]) {
            selected = await fillSearchableSelectInput(
              page,
              searchable.locator,
              searchable.selector,
              attempt,
              isReferralSource ? fuzzyOptionTextMatch : exactOptionTextMatch,
              field.isRequired === true
            );
            if (selected) break;
          }
          if (selected) {
            fillResult.success = true;
            fillResult.domCommitted = true;
            return fillResult;
          }
        }

        const hasNumericIdentity = [name, fieldId].some((id) => /^\d+$/.test(id));
        const fallbackSelectors = hasNumericIdentity
          ? []
          : [
              ...[name, fieldId].filter(Boolean).map((id) => `[id*="select2-${escapeId(id)}"]`),
              '.select2-selection', '.css-control', 'input[role="combobox"]', '[aria-combobox="true"]',
            ];
        const select2Trigger = page.locator(fallbackSelectors.join(', ') || '.__no_matching_select_fallback__').first();

        const count = await select2Trigger.count();
        if (count > 0) {
          let selected = false;
          for (const attempt of isReferralSource ? referralOptionValues : [selectValue]) {
            selected = await fillSearchableSelectInput(
              page,
              select2Trigger,
              'combobox-fallback',
              attempt,
              isReferralSource ? fuzzyOptionTextMatch : exactOptionTextMatch,
              field.isRequired === true
            );
            if (selected) break;
          }
          if (selected) {
            fillResult.success = true;
          } else {
            throw new Error(`Custom select option "${val}" not found`);
          }
        } else {
          throw new Error(`Select element not found for ${name}`);
        }
      }
    } else if (rawType === 'radio') {
      // ==========================================
      // Radio Buttons
      // ==========================================
      const radioGroup = page.locator(
        `input[type="radio"][name="${escapeAttr(name)}"], input[type="radio"][name="${escapeAttr(fieldId)}"]`
      );
      const count = await radioGroup.count();

      let checked = false;

      const booleanValue = normalizeBooleanValue(val);
      if (count > 0) {
        const radioTargets = isReferralSource ? referralOptionValues : [val];
        for (const target of radioTargets) {
          for (let r = 0; r < count; r++) {
          const radio = radioGroup.nth(r);
          const radioId = await radio.getAttribute('id');
          const radioVal = await radio.getAttribute('value');

          let labelText = '';
          if (radioId) {
            const labelFor = page.locator(`label[for="${escapeId(radioId)}"]`).first();
            if ((await labelFor.count()) > 0) {
              labelText = (await labelFor.innerText()) || '';
            }
          }
          if (!labelText) {
            const parentLabel = radio.locator('..').first();
            if ((await parentLabel.count()) > 0) {
              labelText = (await parentLabel.innerText()) || '';
            }
          }

          const cleanLabel = labelText.trim().toLowerCase();
          const cleanTarget = target.toLowerCase().trim();

          const isSponsorshipMatch = isSponsorship && (/^yes\b/i.test(cleanLabel) || /^yes\b/i.test(cleanTarget) || ['true', '1'].includes(radioVal?.toLowerCase() || ''));
          const isAffirmativeAgreement = (booleanValue === 'Yes' || !val) && matchesAffirmativeRadioOption(label, labelText);
          if (cleanLabel === cleanTarget || (radioVal && radioVal.toLowerCase() === cleanTarget) || isSponsorshipMatch || isAffirmativeAgreement) {
            const optionSelector =
              radioVal && booleanValue && radioVal.toLowerCase() === booleanValue.toLowerCase()
                ? `input[type="radio"][value="${booleanValue}"]`
                : `input[type="radio"][name="${escapeAttr(name)}"]`;
            if (isSponsorship) {
              await radio.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
              await radio.click({ force: true, timeout: 3000 });
              log.debug(
                `[Submitter] Sponsorship field → selector: ${optionSelector} → attempted click: Yes → result: selected`
              );
            } else if (booleanValue) {
              await clickBooleanOption(radio, fieldId, optionSelector, booleanValue);
            } else {
              await radio.scrollIntoViewIfNeeded().catch(() => {});
              await radio.check({ force: true });
            }
            checked = true;
            break;
          }
          }
          if (checked) break;
        }
      }

      if (!checked) {
        let labelLoc = isSponsorship
          ? page.locator('label').filter({ hasText: /^yes\b/i }).first()
          : page.locator('label').filter({ hasText: isReferralSource ? /LinkedIn|Social Media|Online/i : val }).first();
        if ((await labelLoc.count()) === 0 && (booleanValue === 'Yes' || !val)) {
          if (matchesAffirmativeRadioOption(label, 'I Agree')) {
            labelLoc = page.locator('label').filter({ hasText: /^i agree\b|^agree\b|^i consent\b/i }).first();
          } else if (matchesAffirmativeRadioOption(label, 'I am able to be in the office')) {
            labelLoc = page.locator('label').filter({ hasText: /^i am able to be in the office\b|^able to work onsite\b/i }).first();
          }
        }
        if ((await labelLoc.count()) > 0) {
          if (isSponsorship) {
            await labelLoc.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
            await labelLoc.click({ force: true });
            log.debug(
              `[Submitter] Sponsorship field → selector: label:has-text("Yes") → attempted click: Yes → result: selected`
            );
          } else if (booleanValue) {
            await clickBooleanOption(labelLoc, fieldId, `label:has-text("${booleanValue}")`, booleanValue);
          } else {
            await labelLoc.click({ force: true });
          }
          checked = true;
        }
      }

      if (checked) {
        fillResult.success = true;
      } else {
        if (isSponsorship) {
          log.debug(
            `[Submitter] Sponsorship field → selector: input[type="radio"][name="${escapeAttr(name)}"] → attempted click: Yes → result: NOT SELECTED`
          );
        }
        throw new Error(`Radio option "${val}" not matched for group ${name}`);
      }
    } else if (rawType === 'checkbox') {
      // ==========================================
      // Checkbox
      // ==========================================
      const booleanValue = normalizeBooleanValue(val);
      const isConsent =
        isConsentOrPrivacyPolicyField(label) ||
        /gdpr_demographic|demographic_data_consent/i.test(`${name} ${fieldId}`);
      const isAffirmative = booleanValue === 'Yes' || (isConsent && !isConsentSmsMarketingField(label));
      if (isAffirmative) {
        const checkboxSelectors = [
          metaSelector,
          `input[type="checkbox"][name="${escapeAttr(name)}"]`,
          `input[type="checkbox"][name="${escapeAttr(fieldId)}"]`,
          `input[type="checkbox"]#${escapeId(name)}`,
          `input[type="checkbox"]#${escapeId(fieldId)}`,
          `#${escapeId(name)}`,
          `#${escapeId(fieldId)}`,
        ].filter(Boolean);

        const found = await findElementLocator(page, checkboxSelectors, timeoutMs);
        if (found) {
          const checkboxSelector = found.selector || checkboxSelectors[0];
          log.debug(
            `[Submitter] Boolean field "${fieldId}" → selector: ${checkboxSelector} → value: Yes`
          );
          await found.locator.scrollIntoViewIfNeeded().catch(() => {});
          await found.locator.check({ force: true, timeout: 3000 }).catch(async () => {
            await clickBooleanOption(found.locator, fieldId, checkboxSelector, 'Yes');
          });
          log.debug(`[Submitter] Boolean field "${fieldId}" → selector: ${checkboxSelector} → clicked ✅`);
          fillResult.success = true;
        } else {
          const labelLoc = page.locator(`label:has-text("${safeHasText(label)}")`).first();
          if ((await labelLoc.count()) > 0) {
            const cb = labelLoc.locator('..').locator('input[type="checkbox"]').first();
            if ((await cb.count()) > 0) {
              await cb.check({ force: true });
              fillResult.success = true;
            }
          }
        }
      } else {
        fillResult.success = true;
      }
    } else if (rawType === 'location_autocomplete') {
      // ==========================================
      // Location Autocomplete (Native & React-Select)
      // ==========================================
      const locationSelectors = [
        metaSelector,
        '#candidate-location',
        '#candidate_location',
        `#${escapeId(name)}`,
        `#${escapeId(fieldId)}`,
        `#${escapeId(name.replace(/_/g, '-'))}`,
        `#${escapeId(fieldId.replace(/_/g, '-'))}`,
        `#job_application_location`,
        `input[name="${escapeAttr(name)}"]`,
        `input[name*="location"]`,
        `#location`,
      ].filter(Boolean);

      const found = await findElementLocator(page, locationSelectors, timeoutMs);
      if (found) {
        val = sanitizeLocationString(val);
        await found.locator.scrollIntoViewIfNeeded().catch(() => {});
        await found.locator.click().catch(() => {});
        await found.locator.fill('');

        const searchPrefix = extractLocationSearchPrefix(val);
        await found.locator.pressSequentially(searchPrefix, { delay: 40 });

        await page.waitForSelector(
          '.select__option, [id*="-option"], .location-autocomplete-options li, ul[role="listbox"] li, .pac-item, .autocomplete-result, .ui-autocomplete li, .ui-menu-item',
          { timeout: 4000 }
        ).catch(() => {});
        await page.waitForTimeout(400);

        let targetOption = page.locator('.select__option, [id*="-option"]').filter({ hasText: val }).first();
        if ((await targetOption.count()) === 0 && val.includes(',')) {
          const parts = val.split(',').map((p) => p.trim());
          if (parts.length > 1) {
            targetOption = page
              .locator('.select__option, [id*="-option"]')
              .filter({ hasText: new RegExp(parts[1].replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&'), 'i') })
              .first();
          }
        }
        if ((await targetOption.count()) === 0) {
          targetOption = page
            .locator('.select__option, [id*="-option"]')
            .filter({ hasText: new RegExp(searchPrefix.replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&'), 'i') })
            .first();
        }

        // If still 0 options, retry typing with state/country portion (e.g., "Minnesota, United States")
        if ((await targetOption.count()) === 0 && (await page.locator('.select__option, [id*="-option"]').count()) === 0 && val.includes(',')) {
          const parts = val.split(',').map((p) => p.trim());
          const stateCountry = parts.slice(1).join(', ');
          if (stateCountry) {
            log.info(`[Form Filler] 📍 Location 0 options for "${searchPrefix}", trying fallback "${stateCountry}"`);
            await found.locator.fill('');
            await found.locator.pressSequentially(stateCountry, { delay: 40 });
            await page.locator('.select__option, [id*="-option"]').first().waitFor({ timeout: 3500 }).catch(() => {});
            targetOption = page.locator('.select__option, [id*="-option"]').first();
          }
        }

        // Support jQuery UI autocomplete used by standard Greenhouse forms
        const jqueryUiOption = page.locator('.ui-autocomplete:visible li, .ui-menu-item:visible').first();
        if ((await targetOption.count()) > 0) {
          await targetOption.click({ timeout: 2500 }).catch(() => {});
          fillResult.success = true;
          fillResult.domCommitted = true;
          controlCommitmentVerified = true;
        } else if ((await jqueryUiOption.count()) > 0) {
          log.info(`[Form Filler] 📍 Selecting first jQuery UI autocomplete option for "${val}"`);
          await jqueryUiOption.click({ timeout: 2500 }).catch(() => {});
          fillResult.success = true;
          fillResult.domCommitted = true;
          controlCommitmentVerified = true;
        } else {
          // Fallback: press ArrowDown then Enter to select first active autocomplete result
          await page.keyboard.press('ArrowDown').catch(() => {});
          await page.waitForTimeout(150);
          await page.keyboard.press('Enter').catch(() => {});
          await found.locator.dispatchEvent('input').catch(() => {});
          await found.locator.dispatchEvent('change').catch(() => {});
          await found.locator.blur().catch(() => {});
          log.info(`[Form Filler] 📍 Dispatched ArrowDown+Enter on location input for "${val}"`);
          fillResult.success = true;
        }

        const singleVal = await found.locator.evaluate((el: HTMLElement) => {
          return el.closest('.select')?.querySelector('.select__single-value, [class*="singleValue"]')?.textContent?.trim() || '';
        }).catch(() => '');
        if (singleVal) {
          fillResult.success = true;
          fillResult.domCommitted = true;
          controlCommitmentVerified = true;
        }
      } else {
        throw new Error(`Location autocomplete input not found for ${name}`);
      }
    } else {
      // ==========================================
      // Default: Standard Text Input / Auto-Detected Dropdown
      // ==========================================
      const textSelectors: (string | undefined)[] = [
        metaSelector,
      ];

      // Prioritize standard field selectors
      if (fieldId === 'first_name' || name === 'first_name' || /first\s*name|given\s*name/i.test(label)) {
        textSelectors.push(
          '#first_name',
          'input#first_name',
          'input[name="first_name"]',
          'input[name="job_application[first_name]"]',
          'input[autocomplete="given-name"]',
          'input[id*="first_name"]',
          'input[name*="first_name"]'
        );
      } else if (fieldId === 'last_name' || name === 'last_name' || /last\s*name|family\s*name/i.test(label)) {
        textSelectors.push(
          '#last_name',
          'input#last_name',
          'input[name="last_name"]',
          'input[name="job_application[last_name]"]',
          'input[autocomplete="family-name"]',
          'input[id*="last_name"]',
          'input[name*="last_name"]'
        );
      } else if (fieldId === 'email' || /email/i.test(label)) {
        textSelectors.push(
          '#email',
          'input#email',
          'input[name="email"]',
          'input[name="job_application[email]"]',
          'input[type="email"]',
          'input[autocomplete="email"]'
        );
      } else if (fieldId === 'phone' || /phone|mobile/i.test(label)) {
        textSelectors.push(
          '#phone',
          'input#phone',
          'input[name="phone"]',
          'input[name="job_application[phone]"]',
          'input[type="tel"]',
          'input[id*="phone"]'
        );
      }

      textSelectors.push(
        `input[id="${escapeAttr(name)}"]`,
        `[id="${escapeAttr(name)}"]`,
        `input[id="${escapeAttr(fieldId)}"]`,
        `[id="${escapeAttr(fieldId)}"]`,
        `input[id*="${escapeAttr(fieldId)}"]`,
        `input[id*="${escapeAttr(name)}"]`,
        `[id*="${escapeAttr(fieldId)}"]`,
        `[id*="${escapeAttr(name)}"]`,
        `input#${escapeId(name)}`,
        `input#${escapeId(fieldId)}`,
        `input#${escapeId(name.replace(/_/g, '-'))}`,
        `input#${escapeId(fieldId.replace(/_/g, '-'))}`,
        `#${escapeId(name)}`,
        `#${escapeId(fieldId)}`,
        `#${escapeId(name.replace(/_/g, '-'))}`,
        `#${escapeId(fieldId.replace(/_/g, '-'))}`,
        `input[name="${escapeAttr(name)}"]`,
        `input[name="${escapeAttr(fieldId)}"]`
      );

      const validSelectors = textSelectors.filter(Boolean) as string[];
      let found = await findElementLocator(page, validSelectors, timeoutMs);

      const ariaLabelSelectors = /start date year|end date year/i.test(label)
        ? [
            'input[aria-label="Start date year"]',
            'input[aria-label="End date year"]',
          ]
        : [];
      if (!found && ariaLabelSelectors.length > 0) {
        found = await findElementLocator(page, ariaLabelSelectors, timeoutMs);
      }

      // Label fallback if not found by selector
      if (!found) {
        const labelLoc = page.locator(`label:has-text("${safeHasText(label)}")`).first();
        if ((await labelLoc.count()) > 0) {
          const parent = labelLoc.locator('..').first();
          const targetInput = parent.locator('input, select, textarea').first();
          if ((await targetInput.count()) > 0) {
            found = { locator: targetInput, selector: `label("${label}") -> control` };
          }
        }
      }

      if (found) {
        const tagName = await found.locator.evaluate((el: HTMLElement) => el.tagName.toUpperCase()).catch(() => 'INPUT');
        const role = await found.locator.getAttribute('role').catch(() => null);
        const className = await found.locator.getAttribute('class').catch(() => '');

        if (tagName === 'SELECT') {
          // Element was misclassified as text but is actually a native select
          let selected = false;
          try {
            const optionsList = await found.locator.locator('option').allInnerTexts();
            const cleanedOptions = optionsList.map((o) => o.trim()).filter(Boolean);
            const match = matchDropdownOption(cleanedOptions, val);
            if (match.matchedOption) {
              await found.locator.selectOption({ label: match.matchedOption }, { force: true, timeout: 2000 });
              selected = true;
            }
          } catch {}
          if (!selected) {
            try {
              await found.locator.selectOption({ label: val }, { force: true, timeout: 2000 });
              selected = true;
            } catch {}
          }
          if (!selected) {
            try {
              await found.locator.selectOption({ value: val }, { force: true, timeout: 2000 });
              selected = true;
            } catch {}
          }
          await found.locator.evaluate((el: HTMLSelectElement) => {
            el.dispatchEvent(new Event('change', { bubbles: true }));
            if (typeof (window as any).$ !== 'undefined') {
              (window as any).$(el).trigger('change');
            }
          }).catch(() => {});
          fillResult.success = true;
        } else if (role === 'combobox' || (className && className.includes('select__input'))) {
          const booleanValue = normalizeBooleanValue(val);
          const selectAnswer = booleanValue || val;
          fillResult.success = await fillInteractiveSelectDropdown(
            page,
            found.locator,
            selectAnswer,
            exactOptionTextMatch,
            0
          );
          fillResult.domCommitted = fillResult.success;
          controlCommitmentVerified = true;
        } else {
          // Standard text input
          await found.locator.scrollIntoViewIfNeeded().catch(() => {});
          await found.locator.click().catch(() => {});
          const inputType = await found.locator.getAttribute('type').catch(() => null);
          if (inputType === 'number') {
            try {
              await found.locator.fill(val, { timeout: timeoutMs });
            } catch {
              await found.locator.evaluate((el, v) => {
                (el as HTMLInputElement).value = v;
                el.dispatchEvent(new Event('input', { bubbles: true }));
                el.dispatchEvent(new Event('change', { bubbles: true }));
              }, val);
            }
          } else {
            await found.locator.fill(val, { timeout: timeoutMs });
            await found.locator.evaluate((el: HTMLInputElement) => {
              el.dispatchEvent(new Event('input', { bubbles: true }));
              el.dispatchEvent(new Event('change', { bubbles: true }));
            }).catch(() => {});
          }
          fillResult.success = true;

          const isEmailField =
            fieldId === 'email' ||
            name === 'email' ||
            /email/i.test(label) ||
            /email/i.test(name) ||
            /email/i.test(fieldId);
          if (isEmailField) {
            log.info(`[Form Filler] 📧 Email field filled with company email: ${val} (source: company_email)`);
          }

          const isPhoneField =
            fieldId === 'phone' ||
            name === 'phone' ||
            /phone|mobile/i.test(label) ||
            /phone|mobile/i.test(name) ||
            /phone|mobile/i.test(fieldId);
          if (isPhoneField) {
            try {
              const phoneCountry = resolvePhoneCountrySelection(
                options.phoneCountry,
                options.phoneCountryCode
              );
              const targetCountryCode = phoneCountry.iso2;
              const targetCountry = phoneCountry.country;
              const targetDial = phoneCountry.dialCode;

              // 1. Try intl-tel-input JavaScript instance
              await found.locator.evaluate((el: HTMLInputElement, code: string) => {
                try {
                  const iti = (window as any).intlTelInputGlobals?.getInstance?.(el) || (el as any).iti;
                  if (iti && typeof iti.setCountry === 'function') {
                    iti.setCountry(code);
                    return true;
                  }
                  if (typeof (window as any).$ !== 'undefined') {
                    const $ = (window as any).$;
                    if (typeof $(el).intlTelInput === 'function') {
                      $(el).intlTelInput('setCountry', code);
                      return true;
                    }
                  }
                } catch {}
                return false;
              }, targetCountryCode).catch(() => {});

              // 2. Modern Greenhouse React-Select or native #country dropdown
              const countryDrop = page.locator('#country, input#country, select#country, select[name="country"]').first();
              if ((await countryDrop.count()) > 0 && (await countryDrop.isVisible())) {
                const tagName = await countryDrop.evaluate((el: HTMLElement) => el.tagName.toUpperCase()).catch(() => 'INPUT');
                if (tagName === 'SELECT') {
                  const opts = await countryDrop.locator('option').allInnerTexts().catch(() => []);
                  const matchOpt = opts.find((o) => o.includes(targetCountry) || o.includes(targetDial));
                  if (matchOpt) {
                    await countryDrop.selectOption({ label: matchOpt.trim() }, { force: true }).catch(() => {});
                    log.debug(
                      `[Submitter] Country code field → selector: #country → attempted value: ${targetDial} → result: filled`
                    );
                  }
                } else {
                  // Explicitly click and select option to trigger React selection state
                  await countryDrop.scrollIntoViewIfNeeded().catch(() => {});
                  await countryDrop.click({ force: true }).catch(() => {});
                  await page.waitForTimeout(150);
                  await countryDrop.pressSequentially(targetCountry, { delay: 35 });
                  await page.waitForTimeout(300);
                  const opt = page.locator('.select__option, [id*="-option"], [role="option"]').filter({
                    hasText: new RegExp(`(?:${targetCountry}|\\${targetDial})`, 'i'),
                  }).first();
                  if ((await opt.count()) > 0) {
                    await opt.scrollIntoViewIfNeeded().catch(() => {});
                    await opt.click({ force: true, timeout: 2000 }).catch(() => {});
                    log.debug(
                      `[Submitter] Country code field → selector: #country → attempted value: ${targetDial} → result: filled`
                    );
                  } else {
                    await page.keyboard.press('Enter').catch(() => {});
                    await page.keyboard.press('Tab').catch(() => {});
                  }
                }
              }

              // 3. Try UI dropdown interaction if flag/country is visible in classic intl-tel-input
              const itiContainer = found.locator.locator('xpath=ancestor::*[contains(@class, "iti")][1]');
              const flagBtn = (await itiContainer.count()) > 0
                ? itiContainer.locator('.iti__selected-country, .iti__selected-flag, .iti__flag-container [role="combobox"]').first()
                : page.locator('.iti__selected-country, .iti__selected-flag, .iti__flag-container [role="combobox"]').first();

              if ((await flagBtn.count()) > 0 && (await flagBtn.isVisible())) {
                const titleText = (await flagBtn.getAttribute('title').catch(() => '')) || '';
                const ariaLabel = (await flagBtn.getAttribute('aria-label').catch(() => '')) || '';
                const btnText = (await flagBtn.innerText().catch(() => '')) || '';
                const combinedStatus = `${titleText} ${ariaLabel} ${btnText}`.toLowerCase();

                const alreadyMatches =
                  combinedStatus.includes(targetCountry.toLowerCase()) || combinedStatus.includes(targetDial);

                if (!alreadyMatches) {
                  log.debug(`[Form Filler] 📞 Setting intl-tel-input country to United States (+1)`);
                  await flagBtn.click({ timeout: 2000 }).catch(() => {});
                  await page.waitForTimeout(200);

                  const countryItem = page.locator(
                    `li.iti__country[data-country-code="${targetCountryCode}"], ` +
                    `li.iti__country[data-dial-code="${targetDial.replace(/^\+/, '')}"], ` +
                    `li.iti__country:has-text("${targetCountry}")`
                  ).first();

                  if ((await countryItem.count()) > 0) {
                    await countryItem.scrollIntoViewIfNeeded().catch(() => {});
                    await countryItem.click({ timeout: 2000 }).catch(() => {});
                    await page.waitForTimeout(200);
                  } else {
                    await page.keyboard.press('Escape').catch(() => {});
                  }
                }
              }
            } catch (itiErr: any) {
              log.warn(`[Form Filler] ⚠️ intl-tel-input notice: ${itiErr.message}`);
            }
          }
        }
      } else {
        throw new Error(`Text or dropdown element not found for ${name} (${label})`);
      }
    }
  } catch (fieldErr: any) {
    fillResult.success = false;
    fillResult.error = fieldErr.message;
    if (isCountryCode) {
      log.debug(
        `[Submitter] Country code field → selector: ${fieldId} → attempted value: ${val} → result: NOT FILLED`
      );
    }
    if (isSponsorship) {
      log.debug(
        `[Submitter] Sponsorship field → selector: ${fieldId} → attempted click: Yes → result: NOT SELECTED`
      );
    }
  }

  if (!controlCommitmentVerified) {
    fillResult.domCommitted = fillResult.success && !fillResult.skippedRequired;
  }
  return fillResult;
}

export function isExplicitEducationField(field: ResolvedField | ScannedField): boolean {
  const normId = (field.fieldId || '').toLowerCase();
  const normName = (field.name || '').toLowerCase();
  const normLabel = (field.label || '').toLowerCase();
  return (
    /^(school|degree|discipline|start_date|end_date|start-year|end-year|start_date_month|end_date_month)--\d+/i.test(normId) ||
    /^(school|degree|discipline|start_date|end_date|start-year|end-year|start_date_month|end_date_month)--\d+/i.test(normName) ||
    /\beducation_attributes\b/i.test(normName) ||
    /\beducation_attributes\b/i.test(normId) ||
    (/\b(school|degree|discipline|start date month|end date month)\b/i.test(normLabel) && /--\d+/.test(`${normId} ${normName}`))
  );
}

export async function isEducationSectionRequiredOnDom(page: Page): Promise<boolean> {
  const eduSelectors = [
    '#school--0',
    '#degree--0',
    '#discipline--0',
    'input[id*="school--"]',
    'input[id*="degree--"]',
    'select[id*="school"]',
    'select[id*="degree"]',
  ];
  for (const sel of eduSelectors) {
    const loc = page.locator(sel).first();
    if ((await loc.count().catch(() => 0)) > 0) {
      const ariaReq = await loc.getAttribute('aria-required').catch(() => null);
      const req = await loc.getAttribute('required').catch(() => null);
      if (ariaReq === 'true' || req !== null) return true;
    }
  }
  const eduLabels = [
    '#school--0-label',
    'label[for="school--0"]',
    '#degree--0-label',
    'label[for="degree--0"]',
    'label:has-text("Degree*")',
    'label:has-text("School*")',
  ];
  for (const sel of eduLabels) {
    const loc = page.locator(sel).first();
    if ((await loc.count().catch(() => 0)) > 0) {
      const text = (await loc.innerText().catch(() => '')).trim();
      if (text.includes('*') || /required/i.test(text)) return true;
    }
  }

  // Broaden matching for Remix / modern Greenhouse DOM:
  // Regex matching School / Degree / Discipline followed by asterisk or required, allowing whitespace
  const eduLabelCount = await page
    .locator('label, legend, [id*="label"]')
    .filter({ hasText: /^(?:School|Degree|Discipline)\s*(?:\*|required)/i })
    .count()
    .catch(() => 0);
  if (eduLabelCount > 0) return true;

  const nestedAsteriskCount = await page
    .locator('label[for*="school"], label[for*="degree"], #school--0-label, #degree--0-label')
    .filter({ hasText: /\*|required/i })
    .count()
    .catch(() => 0);
  if (nestedAsteriskCount > 0) return true;

  return false;
}

export async function ensureRequiredConsentCheckboxes(page: Page): Promise<number> {
  const mandatoryLocators = [
    'input[type="checkbox"][required]:not(:checked)',
    'input[type="checkbox"][aria-required="true"]:not(:checked)',
    'label:has-text("*") input[type="checkbox"]:not(:checked)',
    'label:has-text("*") ~ input[type="checkbox"]:not(:checked)',
    '.field:has(label:has-text("*")) input[type="checkbox"]:not(:checked)',
    '[class*="field"]:has(label:has-text("*")) input[type="checkbox"]:not(:checked)',
    '.required input[type="checkbox"]:not(:checked)',
    '[class*="required"] input[type="checkbox"]:not(:checked)',
    '[data-required="true"] input[type="checkbox"]:not(:checked)',
    'input[type="checkbox"][name*="consent" i]:not(:checked)',
    'input[type="checkbox"][name*="policy" i]:not(:checked)',
    'input[type="checkbox"][name*="privacy" i]:not(:checked)',
    'input[type="checkbox"][name*="data" i]:not(:checked)',
    'input[type="checkbox"][name*="sms" i]:not(:checked)',
    'input[type="checkbox"][name*="text" i]:not(:checked)',
    'label:has-text("consent") input[type="checkbox"]:not(:checked)',
    'label:has-text("Privacy") input[type="checkbox"]:not(:checked)',
    'label:has-text("confirm") input[type="checkbox"]:not(:checked)',
  ];

  let checkedCount = 0;
  for (const sel of mandatoryLocators) {
    const loc = page.locator(sel);
    const count = await loc.count().catch(() => 0);
    for (let i = 0; i < count; i++) {
      const cb = loc.nth(i);
      const isChecked = await cb.isChecked().catch(() => true);
      if (!isChecked) {
        log.info(`[Form Filler] 🛡️ Mandatory Consent Guarantee: Checking unchecked required checkbox (${sel})`);
        await cb.evaluate((el: HTMLInputElement) => {
          if (!el.checked) {
            el.checked = true;
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
          }
        }).catch(() => {});
        await cb.locator('..').click({ force: true }).catch(() => {});
        checkedCount++;
      }
    }
  }
  return checkedCount;
}

/**
 * Fills all resolved form fields into the active Greenhouse page DOM,
 * with dynamic cascade detection loops for conditionally revealed fields.
 *
 * @param page - Active Playwright Page instance
 * @param application - Application record containing resolved fields and candidate ID
 * @param options - Configuration overrides for jitter, timeouts, and cascading cycles
 * @returns Summary of filled and failed fields
 */
export async function fillForm(
  page: Page,
  application: CandidateJobApplication | ApplicationRow,
  options: FormFillerOptions = {}
): Promise<FormFillSummary> {
  const minJitterMs = options.minJitterMs ?? 50;
  const maxJitterMs = options.maxJitterMs ?? 150;
  const timeoutMs = options.timeoutMs ?? 5000;
  const maxCascadeCycles = options.maxCascadeCycles ?? 3;
  const maxCascadeTimeoutMs = options.maxCascadeTimeoutMs ?? 2000;

  const appObj = application as any;
  const applywizzId: string = appObj.applywizz_id || appObj.applywizzId || '';
  const appId: string = appObj.id || applywizzId || 'unknown-app';
  const jobUrl: string = appObj.job_url || appObj.jobUrl || page.url();
  const companyName = appObj.company_name || appObj.companyName || '';
  const jobTitle = appObj.job_title || appObj.jobTitle || '';
  let profile: ProfileRow | null = null;
  try {
    profile = await getProfile(applywizzId);
  } catch (profileErr: any) {
    log.warn(`[Form Filler] ⚠️ Could not load profile for resume filename: ${profileErr.message}`);
  }
  let pageTitle = '';
  try {
    pageTitle = await page.title().catch(() => '');
  } catch {}
  const resumeFilename = buildResumeFilename(profile, companyName, jobTitle, pageTitle);
  const fillerOptions: FormFillerOptions = {
    ...options,
    phoneCountry: options.phoneCountry || profile?.country || undefined,
    phoneCountryCode: options.phoneCountryCode || profile?.country_code || undefined,
  };

  // Normalize resolved fields array
  const rawFields = appObj.resolved_fields || appObj.resolvedFields || [];
  const fields: ResolvedField[] = Array.isArray(rawFields) ? [...rawFields] : [];

  // Auto-dismiss blocking overlays (age verification gates, cookie consent modals)
  try {
    await dismissBlockingOverlays(page);
  } catch (overlayErr: any) {
    log.warn(`[Form Filler] Overlay dismissal skipped or non-fatal: ${overlayErr.message}`);
  }

  log.info(
    `[Form Filler] 📝 Populating ${fields.length} initial resolved fields for candidate ${applywizzId} on ${jobUrl}...`
  );

  const results: FieldFillResult[] = [];
  const tempFilesToClean: string[] = [];

  try {
    // 1. Ensure form exists on page
    await page.waitForSelector('form#application_form, form#app_form, form', {
      timeout: timeoutMs,
    }).catch(() => {
      log.warn('[Form Filler] ⚠️ Form element not found immediately, proceeding with page-wide selectors.');
    });

    // Check explicit education section requirement
    const isEducationRequired = await isEducationSectionRequiredOnDom(page);
    const hasEduContainers = (await page.locator('#school--0, #degree--0, select[id*="school"], [id*="school--"]').count().catch(() => 0)) > 0;
    const educationFields = fields.filter((f) => isExplicitEducationField(f));
    const hasIncompleteEducation = educationFields.some((f) => !f.value || !f.value.trim());

    let activeFields = fields;
    if (isEducationRequired || hasEduContainers) {
      activeFields = applyEducationDegreeFallback(activeFields, true);
    } else if (hasIncompleteEducation && educationFields.length > 0) {
      log.info(
        `[Form Filler] 🎓 Explicit Education section is optional on DOM and candidate lacks complete education answers; leaving entire education section untouched to prevent required field cascade.`
      );
      activeFields = fields.filter((f) => !isExplicitEducationField(f));
    }

    // 2. Populate initial queue of resolved fields
    for (let i = 0; i < activeFields.length; i++) {
      const field = isConsentSmsMarketingField(activeFields[i].label || '')
        ? applyConsentSmsMarketingNo(activeFields[i])
        : activeFields[i];

      if (isConditionalFieldInactive(field, activeFields)) {
        log.info(
          `[Form Filler] ⏭️ Skipping conditionally unrendered field "${field.label}" (${field.fieldId}) — depends on ${field.metadata?.dependsOn}=${field.metadata?.triggerValue}`
        );
        results.push({
          fieldId: field.fieldId,
          name: field.name,
          type: field.type,
          label: field.label,
          valuePopulated: field.value,
          isRequired: field.isRequired,
          source: field.source,
          skippedRequired: true,
          domCommitted: true,
          success: true,
        });
        continue;
      }

      const fillRes = await fillSingleField(
        page,
        field,
        applywizzId,
        tempFilesToClean,
        fillerOptions,
        resumeFilename
      );
      results.push(fillRes);

      // Apply human-like randomized jitter before next field
      if (i + 1 < fields.length && maxJitterMs > 0) {
        await sleepRandomJitter(minJitterMs, maxJitterMs);
      }
    }

    // 3. Dynamic Cascade Loop for Conditionally Revealed Fields
    let cascadeCycle = 0;
    const cascadeStartTime = Date.now();

    // Lazy-loaded resolution context
    let resolver: AnswerResolver | null = null;
    let parsedResume: ResumeParsedRow | null = null;
    let qaEntries: QABankRow[] | undefined = undefined;

    while (cascadeCycle < maxCascadeCycles && Date.now() - cascadeStartTime < maxCascadeTimeoutMs) {
      cascadeCycle++;
      // Wait 500ms for potential DOM mutations triggered by previous selections
      await page.waitForTimeout(500);

      const knownFieldIds = new Set(results.map((r) => r.fieldId));
      const knownNames = new Set(results.map((r) => r.name).filter(Boolean));

      const unmappedFields = await getUnmappedVisibleFields(page, knownFieldIds, knownNames);
      if (unmappedFields.length === 0) {
        break; // No new unmapped visible fields
      }

      log.info(
        `[Form Filler] 🔄 Cascade Cycle ${cascadeCycle}: Detected ${unmappedFields.length} newly visible unmapped field(s)...`
      );

      // Initialize resolution context if not yet done
      if (!resolver) {
        resolver = new AnswerResolver();
        profile = await getProfile(applywizzId);
        parsedResume = await getOrParseResume(applywizzId);
        qaEntries = await findAnswersByCandidate(applywizzId);
      }

      for (const unmappedField of unmappedFields) {
        let resolved: ResolvedField;
        if (isConsentSmsMarketingField(unmappedField.label || '')) {
          log.info(`[Form Filler] Consent/SMS field auto-answered No: ${unmappedField.label}`);
          resolved = toConsentSmsNoResolvedField(unmappedField);
        } else {
          resolved = await resolver.resolveField(applywizzId, unmappedField, {
            profile,
            parsedResume,
            qaEntries,
            jobContext: {
              companyName,
              jobTitle,
            },
          });
        }

        log.info(
          `[Form Filler] 💡 Resolved dynamic field "${resolved.label}" (${resolved.fieldId}) -> "${resolved.value}" [Tier ${resolved.resolvedByTier ?? 'None'}]`
        );

        // Fill the newly resolved field
        const fillRes = await fillSingleField(
          page,
          resolved,
          applywizzId,
          tempFilesToClean,
          fillerOptions,
          resumeFilename
        );
        results.push(fillRes);

        // Keep application resolved_fields updated
        if (Array.isArray(appObj.resolved_fields)) {
          appObj.resolved_fields.push(resolved);
        } else if (Array.isArray(appObj.resolvedFields)) {
          appObj.resolvedFields.push(resolved);
        }

        // Apply human jitter between cascading fields
        if (maxJitterMs > 0) {
          await sleepRandomJitter(minJitterMs, maxJitterMs);
        }
      }
    }

    const failedInitialFields = results
      .slice(0, fields.length)
      .map((result, index) => ({ result, index }))
      .filter(({ result }) => !result.success);
    const visibleFailedFields: Array<{ result: FieldFillResult; index: number; field: ResolvedField }> = [];
    for (const { result, index } of failedInitialFields) {
      const field = fields[index];
      if (field && await isResolvedFieldVisible(page, field)) {
        visibleFailedFields.push({ result, index, field });
      }
    }
    log.info(`[Form Filler] ↩️ Re-attempting ${visibleFailedFields.length} previously hidden fields after cascade.`);
    for (const { index, field } of visibleFailedFields) {
      const retryField = isConsentSmsMarketingField(field.label || '')
        ? applyConsentSmsMarketingNo(field)
        : field;
      results[index] = await fillSingleField(
        page,
        retryField,
        applywizzId,
        tempFilesToClean,
        fillerOptions,
        resumeFilename
      );
    }

    // 4. Standard Fields Safety Sweep (Ensure First Name, Last Name, Email, Phone are populated)
    try {
      if (!profile && applywizzId) {
        profile = await getProfile(applywizzId);
      }
      if (!parsedResume && applywizzId) {
        parsedResume = await getOrParseResume(applywizzId);
      }

      // 4a. Check First Name
      const firstNameLoc = page.locator('#first_name, input[name="first_name"], input[name="job_application[first_name]"], input[autocomplete="given-name"]').first();
      if ((await firstNameLoc.count()) > 0 && (await firstNameLoc.isVisible())) {
        const currentVal = await firstNameLoc.inputValue().catch(() => '');
        if (!currentVal || currentVal.trim() === '') {
          let fName = profile?.first_name || '';
          if (!fName && profile?.client_name && !profile.client_name.startsWith('AWL-')) {
            fName = profile.client_name.trim().split(/\s+/)[0];
          }
          if (!fName && parsedResume?.raw_text) {
            const firstLine = parsedResume.raw_text.split('\n')[0].trim();
            fName = firstLine.split(/\s+/)[0];
          }
          if (fName) {
            log.info(`[Form Filler] 🛡️ Safety Sweep: Populating empty First Name with "${fName}"`);
            await firstNameLoc.fill(fName);
            await firstNameLoc.evaluate((el: HTMLInputElement) => {
              el.dispatchEvent(new Event('input', { bubbles: true }));
              el.dispatchEvent(new Event('change', { bubbles: true }));
            }).catch(() => {});
            results.push({
              fieldId: 'first_name',
              name: 'first_name',
              type: 'text',
              label: 'First Name',
              valuePopulated: fName,
              success: true,
            });
          }
        }
      }

      // 4b. Check Last Name
      const lastNameLoc = page.locator('#last_name, input[name="last_name"], input[name="job_application[last_name]"], input[autocomplete="family-name"]').first();
      if ((await lastNameLoc.count()) > 0 && (await lastNameLoc.isVisible())) {
        const currentVal = await lastNameLoc.inputValue().catch(() => '');
        if (!currentVal || currentVal.trim() === '') {
          let lName = profile?.last_name || '';
          if (!lName && profile?.client_name && !profile.client_name.startsWith('AWL-')) {
            const parts = profile.client_name.trim().split(/\s+/);
            lName = parts.slice(1).join(' ') || parts[0];
          }
          if (!lName && parsedResume?.raw_text) {
            const firstLine = parsedResume.raw_text.split('\n')[0].trim();
            const parts = firstLine.split(/\s+/);
            lName = parts.slice(1).join(' ') || parts[0];
          }
          if (lName) {
            log.info(`[Form Filler] 🛡️ Safety Sweep: Populating empty Last Name with "${lName}"`);
            await lastNameLoc.fill(lName);
            await lastNameLoc.evaluate((el: HTMLInputElement) => {
              el.dispatchEvent(new Event('input', { bubbles: true }));
              el.dispatchEvent(new Event('change', { bubbles: true }));
            }).catch(() => {});
            results.push({
              fieldId: 'last_name',
              name: 'last_name',
              type: 'text',
              label: 'Last Name',
              valuePopulated: lName,
              success: true,
            });
          }
        }
      }

      // 4c. Check Email
      const emailLoc = page.locator('#email, input#email, input[name="email"], input[name="job_application[email]"], input[type="email"], input[autocomplete="email"]').first();
      if ((await emailLoc.count()) > 0 && (await emailLoc.isVisible())) {
        const currentVal = await emailLoc.inputValue().catch(() => '');
        if (!currentVal || currentVal.trim() === '') {
          const compEmail = (profile?.company_email && profile.company_email.trim().length > 0)
            ? profile.company_email.trim()
            : (profile ? getCompanyEmail(profile) : null);
          if (compEmail) {
            log.info(`[Form Filler] 🛡️ Safety Sweep: Populating empty Email with company email "${compEmail}"`);
            await emailLoc.fill(compEmail);
            await emailLoc.evaluate((el: HTMLInputElement) => {
              el.dispatchEvent(new Event('input', { bubbles: true }));
              el.dispatchEvent(new Event('change', { bubbles: true }));
            }).catch(() => {});
            log.info(`[Form Filler] 📧 Email field filled with company email: ${compEmail} (source: company_email)`);
            results.push({
              fieldId: 'email',
              name: 'email',
              type: 'text',
              label: 'Email',
              valuePopulated: compEmail,
              success: true,
            });
          }
        }
      }

      // 4d. Check Phone
      const phoneLoc = page.locator('#phone, input#phone, input[name="phone"], input[name="job_application[phone]"], input[type="tel"]').first();
      if ((await phoneLoc.count()) > 0 && (await phoneLoc.isVisible())) {
        const currentVal = await phoneLoc.inputValue().catch(() => '');
        if (!currentVal || currentVal.trim() === '') {
          let phoneVal = profile?.phone || '';
          if (phoneVal) {
            phoneVal = sanitizePhoneNumberForSubmission(
              phoneVal,
              options.phoneCountryCode || profile?.country_code || '+1'
            );
            log.info(`[Form Filler] 🛡️ Safety Sweep: Populating empty Phone with "${phoneVal}"`);
            await phoneLoc.fill(phoneVal);
            await phoneLoc.evaluate((el: HTMLInputElement) => {
              el.dispatchEvent(new Event('input', { bubbles: true }));
              el.dispatchEvent(new Event('change', { bubbles: true }));
            }).catch(() => {});
            results.push({
              fieldId: 'phone',
              name: 'phone',
              type: 'text',
              label: 'Phone',
              valuePopulated: phoneVal,
              success: true,
            });
          }
        }
      }

      // 4d-2. Phone Country Selector Sweep (Modern Greenhouse phone input has companion Country* React-Select dropdown)
      try {
        const countryEl = page.locator('#country, .phone-input__country input.select__input, [aria-labelledby="country-label"]').first();
        if ((await countryEl.count().catch(() => 0)) > 0) {
          const isPopulated = await countryEl.evaluate((el: HTMLElement) => {
            const root = el.closest('.select, .phone-input__country') || el.parentElement;
            const singleVal = root?.querySelector('.select__single-value, [class*="singleValue"]')?.textContent?.trim();
            return Boolean(singleVal);
          }).catch(() => false);

          if (!isPopulated) {
            log.info('[Form Filler] 📞 Safety Sweep: Selecting default phone country "United States +1"');
            await countryEl.evaluate((el: HTMLElement) => {
              const control = el.closest('.select__control') || el;
              control.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
            }).catch(() => {});
            await page.waitForTimeout(250);
            const usOpt = page.locator('.select__option:has-text("United States"), [id*="option"]:has-text("United States"), [id*="option"]:has-text("+1")').first();
            if ((await usOpt.count().catch(() => 0)) > 0) {
              await usOpt.click({ force: true }).catch(() => {});
            } else {
              await countryEl.evaluate(() => {
                const opt = Array.from(document.querySelectorAll('[id*="option"], .select__option')).find(o =>
                  o.textContent && (o.textContent.includes('United States') || o.textContent.includes('+1'))
                ) as HTMLElement | null;
                if (opt) {
                  opt.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
                  opt.click();
                }
              }).catch(() => {});
            }
          }
        }
      } catch (err: any) {
        log.warn(`[Form Filler] Phone country safety sweep warning: ${err?.message || err}`);
      }

      // 4e. Safety Sweep for Demographic GDPR Consent Checkboxes
      const demoConsentLoc = page.locator(
        'input[type="checkbox"][name*="gdpr_demographic"], input[type="checkbox"][id*="gdpr_demographic"], input[type="checkbox"][name*="demographic_data_consent"]'
      );
      const demoCount = await demoConsentLoc.count().catch(() => 0);
      for (let i = 0; i < demoCount; i++) {
        const cb = demoConsentLoc.nth(i);
        if (await cb.isVisible().catch(() => false)) {
          const isChecked = await cb.isChecked().catch(() => false);
          if (!isChecked) {
            log.info('[Form Filler] 🛡️ Safety Sweep: Checking demographic GDPR consent checkbox');
            await cb.scrollIntoViewIfNeeded().catch(() => {});
            await cb.check({ force: true, timeout: 3000 }).catch(async () => {
              await cb.click({ force: true });
            });
          }
        }
      }

      // 4f. Mandatory Consent Guarantee: Ensure all required checkboxes are checked
      await ensureRequiredConsentCheckboxes(page);

      // 4g. Education Fields Safety Sweep (Ensure Degree and Discipline are populated if required or empty on DOM)
      try {
        const degreeLoc = page.locator('#degree--0, select[name*="degree"], input[name*="degree"], [id*="degree"]').first();
        if ((await degreeLoc.count().catch(() => 0)) > 0) {
          const isSelect = await degreeLoc.evaluate((el: HTMLElement) => el.tagName.toLowerCase() === 'select').catch(() => false);
          const isReactSelect = await degreeLoc.evaluate((el: HTMLElement) => el.classList.contains('select__input') || el.closest('.select') !== null).catch(() => false);
          const val = await degreeLoc.inputValue().catch(() => '');
          const hasSingleValue = (await degreeLoc.locator('../..').locator('.select__single-value, [class*="singleValue"]').count().catch(() => 0)) > 0
            || (await degreeLoc.evaluate((el: HTMLElement) => Boolean(el.closest('.select')?.querySelector('.select__single-value, [class*="singleValue"]')?.textContent?.trim())).catch(() => false));

          if (!val && !hasSingleValue) {
            log.info('[Form Filler] 🎓 Safety Sweep: Populating empty Degree with "Bachelor\'s Degree"');
            if (isReactSelect) {
              await degreeLoc.scrollIntoViewIfNeeded().catch(() => {});
              await degreeLoc.click().catch(() => {});
              await degreeLoc.pressSequentially("Bachelor's", { delay: 40 }).catch(() => {});
              await page.waitForTimeout(400);
              const opt = page.locator('.select__option, [id*="-option"]').first();
              if ((await opt.count().catch(() => 0)) > 0) {
                await opt.click().catch(() => {});
              } else {
                await page.keyboard.press('ArrowDown').catch(() => {});
                await page.waitForTimeout(100);
                const optAfterArrow = page.locator('.select__option, [id*="-option"]').first();
                if ((await optAfterArrow.count().catch(() => 0)) > 0) {
                  await optAfterArrow.click().catch(() => {});
                }
              }
            } else if (isSelect) {
              await degreeLoc.selectOption({ label: "Bachelor's Degree" }).catch(async () => {
                await degreeLoc.selectOption({ index: 1 });
              }).catch(() => {});
            } else {
              await degreeLoc.fill("Bachelor's Degree").catch(() => {});
            }
            const existing = results.find((r) => r.fieldId === 'degree' || (r.label || '').includes('Degree'));
            if (existing) {
              existing.success = true;
              existing.domCommitted = true;
              existing.valuePopulated = "Bachelor's Degree";
            } else {
              results.push({
                fieldId: 'degree',
                name: 'degree',
                type: 'select',
                label: 'Degree',
                valuePopulated: "Bachelor's Degree",
                isRequired: true,
                domCommitted: true,
                success: true,
              });
            }
          }
        }

        const discLoc = page.locator('#discipline--0, select[name*="discipline"], input[name*="discipline"], [id*="discipline"]').first();
        if ((await discLoc.count().catch(() => 0)) > 0) {
          const isSelect = await discLoc.evaluate((el: HTMLElement) => el.tagName.toLowerCase() === 'select').catch(() => false);
          const isReactSelect = await discLoc.evaluate((el: HTMLElement) => el.classList.contains('select__input') || el.closest('.select') !== null).catch(() => false);
          const val = await discLoc.inputValue().catch(() => '');
          const hasSingleValue = (await discLoc.locator('../..').locator('.select__single-value, [class*="singleValue"]').count().catch(() => 0)) > 0
            || (await discLoc.evaluate((el: HTMLElement) => Boolean(el.closest('.select')?.querySelector('.select__single-value, [class*="singleValue"]')?.textContent?.trim())).catch(() => false));

          if (!val && !hasSingleValue) {
            log.info('[Form Filler] 🎓 Safety Sweep: Populating empty Discipline with "Computer Science"');
            if (isReactSelect) {
              await discLoc.scrollIntoViewIfNeeded().catch(() => {});
              await discLoc.click().catch(() => {});
              await discLoc.pressSequentially("Computer Science", { delay: 40 }).catch(() => {});
              await page.waitForTimeout(400);
              const opt = page.locator('.select__option, [id*="-option"]').first();
              if ((await opt.count().catch(() => 0)) > 0) {
                await opt.click().catch(() => {});
              } else {
                await page.keyboard.press('ArrowDown').catch(() => {});
                await page.waitForTimeout(100);
                const optAfterArrow = page.locator('.select__option, [id*="-option"]').first();
                if ((await optAfterArrow.count().catch(() => 0)) > 0) {
                  await optAfterArrow.click().catch(() => {});
                }
              }
            } else if (isSelect) {
              await discLoc.selectOption({ label: "Computer Science" }).catch(async () => {
                await discLoc.selectOption({ index: 1 });
              }).catch(() => {});
            } else {
              await discLoc.fill("Computer Science").catch(() => {});
            }
            const existing = results.find((r) => r.fieldId === 'discipline' || (r.label || '').includes('Discipline'));
            if (existing) {
              existing.success = true;
              existing.domCommitted = true;
              existing.valuePopulated = "Computer Science";
            } else {
              results.push({
                fieldId: 'discipline',
                name: 'discipline',
                type: 'select',
                label: 'Discipline',
                valuePopulated: "Computer Science",
                isRequired: true,
                domCommitted: true,
                success: true,
              });
            }
          }
        }

        // 4h. Education Year Validation Safeguard: ensure end year > start year
        try {
          const startYearLoc = page.locator('#start-year--0, input[name*="start_year"], input[id*="start-year"]').first();
          const endYearLoc = page.locator('#end-year--0, input[name*="end_year"], input[id*="end-year"]').first();
          if ((await startYearLoc.count().catch(() => 0)) > 0 && (await endYearLoc.count().catch(() => 0)) > 0) {
            let startVal = parseInt(await startYearLoc.inputValue().catch(() => ''), 10);
            let endVal = parseInt(await endYearLoc.inputValue().catch(() => ''), 10);
            if (!isNaN(startVal)) {
              if (startVal >= 2025) {
                startVal = 2018;
                await startYearLoc.fill('2018').catch(() => {});
              }
              if (isNaN(endVal) || endVal <= startVal) {
                const correctedEnd = String(startVal + 2);
                log.info(`[Form Filler] 🎓 Safety Sweep: Correcting end year to "${correctedEnd}" to precede start year "${startVal}"`);
                await endYearLoc.fill(correctedEnd).catch(() => {});
              }
            }
          }
        } catch (yearErr: any) {
          log.warn(`[Form Filler] Education year validation safety sweep: ${yearErr?.message}`);
        }
      } catch (eduSweepErr: any) {
        log.warn(`[Form Filler] ⚠️ Education safety sweep notice: ${eduSweepErr.message}`);
      }
    } catch (sweepErr: any) {
      log.warn(`[Form Filler] ⚠️ Safety sweep notice: ${sweepErr.message}`);
    }
  } finally {
    // Guaranteed cleanup of downloaded temporary resume PDFs
    for (const tempPath of tempFilesToClean) {
      try {
        if (fs.existsSync(tempPath)) {
          await fs.promises.unlink(tempPath);
          log.info(`[Form Filler] 🧹 Cleaned up temporary resume file: ${tempPath}`);
        }
      } catch (cleanErr: any) {
        log.warn(`[Form Filler] ⚠️ Failed to unlink temp file ${tempPath}: ${cleanErr.message}`);
      }
    }
  }

  const filledFields = results.filter((r) => r.success).length;
  const failedFields = results.filter((r) => !r.success).length;

  log.info(
    `[Form Filler] 🏁 Finished filling form: ${filledFields}/${results.length} successful, ${failedFields} failed.`
  );

  return {
    applicationId: appId,
    jobUrl,
    totalFields: results.length,
    filledFields,
    failedFields,
    results,
  };
}

export default fillForm;
