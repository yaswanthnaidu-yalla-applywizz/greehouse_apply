/**
 * @fileoverview 5-Tier Answer Resolution Engine Orchestrator (Greenhouse V2).
 *
 * Coordinates resolution in strict waterfall sequence (100% offline during resolution):
 * - Tier 1: Supabase profiles + exact candidate_qa_bank match (source: 'supabase', tier: 1)
 * - Tier 2: Parsed resume cache / Supabase Storage PDF parse (source: 'resume_parse', tier: 2)
 * - Tier 3: Semantic search over candidate profile facts, then candidate QA bank
 * - Tier 4: Fuzzy search over candidate profile facts, then candidate QA bank
 * - Tier 5: LLM synthesis + automatic QA bank writeback (source: 'ai', tier: 5)
 * - Fallback: Unresolved field (source: 'unresolved', tier: null)
 *
 * No ApplyWizz API calls are made during resolution. New candidates are onboarded at ingestion time only.
 */

import fs from 'fs';
import path from 'path';
import config from '../config/env.js';
import { getProfile, type ProfileRow } from '../db/profiles.js';
import { findAnswersByCandidate, type QABankRow } from '../db/qaBank.js';
import { getOrParseResume, type ResumeParsedRow } from './tier2ResumeParse.js';
import {
  isDateComponentField,
  resolveFromPayloadStructured,
  resolveTier1,
} from './tier1Supabase.js';
import { resolveTier2 } from './tier2ResumeParse.js';
import { extractEducationDateSubfield } from './educationDates.js';
import { findSemanticMatch } from './semanticSearch.js';
import { resolveTier3 } from './tier3FuzzyMatch.js';
import { resolveTier5, resolveTier5Batch, TIER5_BATCH_CHUNK_SIZE, getSessionLlmMetrics, resetSessionLlmMetrics } from './tier5LLM.js';
import { createIngestTier5Stages } from './tier5LLM.js';
import { preserveNewerAuthoritativeAnswers, resolveIngestTier5, type IngestTier5Work } from './ingestTier5Coordinator.js';
import { classifyTier5Question, getEffectiveFieldOptions, getPersistedFieldOptions } from './llmSynthesizer.js';
import { generateFingerprint, normalizeText } from './fingerprint.js';
import {
  recordAiReviewProposals,
  type AiReviewProposalItem,
} from '../db/aiAnswerReviews.js';
import { isPhoneNumberField, resumeAnswerMatchesPhone } from './candidateEvidence.js';
import { matchCorporatePolicy, enforceCorporatePolicy } from './corporatePolicies.js';
import {
  enqueueApplication,
  getApplicationByCandidateAndJob,
  getApplicationByTaskId,
  RESOLVE_AUTO_ENQUEUE_ELIGIBLE,
  upsertApplication,
} from '../db/applications.js';
import { resolveShortlink, resolveShortlinksBatch, atsFromUrl } from '../scanner/csvDeduplicator.js';
import { hasSecurityClearanceQuestion } from '../scanner/securityClearance.js';
import { getApplicationExclusionReasons } from './applicationExclusions.js';
import type {
  ApplicationStatus,
  CandidateJobApplication,
  CandidateSegment,
  IngestFilterApplication,
  JobPostingFacts,
  ResolutionExecution,
  ResolvedField,
  ScannedField,
  ScannedJobTemplate,
} from '../types/index.js';
import { ResolverProgressTracker, type ResolverProgressCallback } from './progressTracker.js';
import { createLogger, haltWithDevAlert, isMissingTableError, isSupabaseConnectionError } from '../utils/logger.js';
import { isPipelineCompactLogging } from '../utils/pipelineLogging.js';
import { throwIfPipelineAborted } from '../orchestrator/pipelineAbort.js';
import { hasAnyNonEmptyResolvedField } from '../utils/resolvedFields.js';
import { wsManager } from '../server/ws.js';
import { matchChoiceOption, matchSingleCheckboxOption } from '../utils/choiceOptions.js';
import { classifyFieldIntent } from './fieldIntent.js';
import { resolveDeterministicPolicy } from './deterministicPolicies.js';
import {
  applicationNeedsOperatorReview,
  applicationShouldBeFilteredOut,
  countRequiredAiFields,
  countUnresolvedRequiredFields,
} from './needsReview.js';

export {
  applicationNeedsOperatorReview,
  applicationShouldBeFilteredOut,
  countAiFields,
  countUnresolvedRequiredFields,
} from './needsReview.js';


function parseScoreFromJob(score: string | number | undefined): number | null {
  if (score === undefined || score === '') return null;
  const parsed = typeof score === 'number' ? score : parseFloat(score.trim());
  return Number.isFinite(parsed) ? parsed : null;
}

const log = createLogger('Answer Resolver');

const US_STATE_CODES = new Set([
  'AL', 'AK', 'AZ', 'AR', 'CA', 'CO', 'CT', 'DE', 'FL', 'GA', 'HI', 'ID', 'IL',
  'IN', 'IA', 'KS', 'KY', 'LA', 'ME', 'MD', 'MA', 'MI', 'MN', 'MS', 'MO', 'MT',
  'NE', 'NV', 'NH', 'NJ', 'NM', 'NY', 'NC', 'ND', 'OH', 'OK', 'OR', 'PA', 'RI',
  'SC', 'SD', 'TN', 'TX', 'UT', 'VT', 'VA', 'WA', 'WV', 'WI', 'WY',
]);

const US_STATE_NAMES = new Set([
  'alabama', 'alaska', 'arizona', 'arkansas', 'california', 'colorado', 'connecticut',
  'delaware', 'florida', 'georgia', 'hawaii', 'idaho', 'illinois', 'indiana', 'iowa',
  'kansas', 'kentucky', 'louisiana', 'maine', 'maryland', 'massachusetts', 'michigan',
  'minnesota', 'mississippi', 'missouri', 'montana', 'nebraska', 'nevada', 'new hampshire',
  'new jersey', 'new mexico', 'new york', 'north carolina', 'north dakota', 'ohio',
  'oklahoma', 'oregon', 'pennsylvania', 'rhode island', 'south carolina', 'south dakota',
  'tennessee', 'texas', 'utah', 'vermont', 'virginia', 'washington', 'west virginia',
  'wisconsin', 'wyoming',
]);

function profileIndicatesUsLocation(profile: ProfileRow | null): boolean {
  const additional = profile?.raw_api_payload?.additional_information;
  if (!additional || typeof additional !== 'object') return false;
  const values = [additional.zip_or_country, additional.state_of_residence]
    .map((value) => String(value ?? '').trim())
    .filter(Boolean);
  return values.some((value) =>
    /\bunited states(?: of america)?\b|\busa\b|\bu\.s\.a?\b/i.test(value) ||
    value.split(/[\s,/-]+/).some((part) => US_STATE_CODES.has(part.toUpperCase())) ||
    value.toLowerCase().split(/[,/]+/).some((part) => US_STATE_NAMES.has(part.trim()))
  );
}

function getFieldOptions(field: ScannedField): string[] | undefined {
  return getPersistedFieldOptions(field);
}

export function isUnsupportedUuidAnswer(field: ScannedField, answer: string): boolean {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(answer.trim())) {
    return false;
  }
  if (field.options?.some((option) => normalizeText(option) === normalizeText(answer))) return false;
  return !/\b(?:uuid|unique id|unique identifier|candidate id|application id|employee id|reference id|tracking id|id number)\b/i.test(
    `${field.label} ${field.name} ${field.fieldId}`
  );
}

/**
 * Attachment fields are submission obligations even when Greenhouse describes
 * them as optional alternatives, such as "LinkedIn Profile or Resume".
 * Ordinary optional questions must continue to bypass the resolver waterfall.
 */
export function isAttachmentObligation(field: ScannedField | ResolvedField): boolean {
  const combined = `${field.fieldId || ''} ${field.name || ''} ${field.label || ''}`;
  return field.type === 'file' && /resume|curriculum vitae|\bcv\b/i.test(combined) && !/cover\s*letter|cover_letter/i.test(combined);
}

export function isSchoolField(field: ScannedField): boolean {
  // If field has discrete choice options including boolean or not-applicable, it is not a free-form school input
  if (
    field.options &&
    field.options.length > 0 &&
    field.options.some((o) => /^(yes|no|not applicable|n\/a)$/i.test(o.trim()))
  ) {
    return false;
  }

  const norm = `${field.fieldId} ${field.name} ${field.label}`.toLowerCase();
  // Do not treat complex eligibility/authorization/opt questions as school fields just because they mention institution
  if (/\b(?:opt|stem|extension|sponsorship|eligible|authorization|visa)\b/i.test(norm)) {
    return false;
  }

  return (
    /\bschool\b/i.test(norm) ||
    /\buniversity\b/i.test(norm) ||
    /\binstitution\b/i.test(norm) ||
    /school--\d+/i.test(norm)
  );
}

export function alignResolvedChoice(
  field: ScannedField,
  resolved: ResolvedField,
  effectiveOptions?: string[]
): ResolvedField {
  const options = effectiveOptions || getEffectiveFieldOptions(field) || field.options;
  const persistedOptions = getPersistedFieldOptions(field);
  const { options: _inferredOptions, ...resolvedWithoutOptions } = resolved;
  const baseWithOptions = {
    ...resolvedWithoutOptions,
    ...(persistedOptions ? { options: persistedOptions } : {}),
    ...(field.optionsComplete === undefined ? {} : { optionsComplete: field.optionsComplete }),
    ...(field.metadata ? { metadata: field.metadata } : {}),
  };
  if (resolved.source === 'unresolved' || !resolved.value.trim()) return baseWithOptions;
  if (
    (field.type === 'select' || field.type === 'radio') &&
    /\b(?:month|year)\b/i.test(field.label) &&
    /\b(?:start|end|graduation)\b/i.test(field.label) &&
    /^\d{4}-\d{2}-\d{2}(?:$|T)/.test(resolved.value.trim())
  ) {
    return { ...baseWithOptions, value: '', source: 'unresolved', resolvedByTier: null, confidence: 0 };
  }
  if (isUnsupportedUuidAnswer(field, resolved.value)) {
    log.warn(`[Resolver] Rejected UUID-shaped answer for non-identifier field "${field.label}"`);
    return {
      ...baseWithOptions,
      value: '',
      source: 'unresolved',
      resolvedByTier: null,
      confidence: 0,
    };
  }
  const isUrlField =
    field.metadata?.inputType === 'url' ||
    field.type === 'url' ||
    /\b(?:url|website|portfolio|linkedin|github)\b/i.test(`${field.label} ${field.name} ${field.fieldId}`);
  const isLinkedInField = /\blinkedin\b/i.test(`${field.label} ${field.name} ${field.fieldId}`);
  if (
    isLinkedInField &&
    /^(?:https?:\/\/(?:www\.)?)?(?:n\/?a|none|null|not applicable)$/i.test(resolved.value.trim())
  ) {
    return {
      ...baseWithOptions,
      value: 'N/A',
      confidence: Math.max(resolved.confidence, 0.95),
    };
  }
  if (
    isUrlField &&
    !isLinkedInField &&
    (/^(?:yes|no|true|false)$/i.test(resolved.value.trim()) ||
      /^(?:https?:\/\/(?:www\.)?)?(?:n\/?a|none|null|not applicable)$/i.test(resolved.value.trim()))
  ) {
    log.warn(`[Resolver] Rejected non-URL answer "${resolved.value}" for URL field "${field.label}"`);
    return {
      ...baseWithOptions,
      value: '',
      source: 'unresolved',
      resolvedByTier: null,
      confidence: 0,
    };
  }
  if (field.type === 'checkbox') {
    if (
      !field.isRequired ||
      field.optionsComplete === false ||
      !options?.length
    ) {
      return baseWithOptions;
    }
    if (/^(?:true|false)$/i.test(resolved.value.trim())) {
      const isTrue = resolved.value.trim().toLowerCase() === 'true';
      const hasNegativeOption = options.some((opt) =>
        /\b(?:not agree|disagree|do not|decline|no)\b/i.test(opt)
      );
      if (isTrue && options.length > 0 && !hasNegativeOption && !/^(?:true|false)$/i.test(options[0].trim())) {
        const affirmativeOpt =
          options.find((opt) => /^i agree\b/i.test(opt.trim())) ||
          options.find((opt) => /\b(?:agree|read|accept|certify|yes)\b/i.test(opt)) ||
          options[0];
        return { ...baseWithOptions, value: affirmativeOpt };
      }
      return baseWithOptions;
    }
    const matchedCheckbox = matchSingleCheckboxOption(resolved.value, options);
    if (matchedCheckbox) return { ...baseWithOptions, value: matchedCheckbox };
    return {
      ...baseWithOptions,
      value: '',
      source: 'unresolved',
      resolvedByTier: null,
      confidence: 0,
    };
  }
  if (field.type !== 'select' && field.type !== 'radio') return baseWithOptions;

  // Select fields with no scanned options (e.g. Ashby autocomplete or custom select controls where options were empty)
  if ((field.fieldId?.startsWith('_systemfield_') || field.type === 'select') && (!options || options.length === 0)) {
    return baseWithOptions;
  }

  if (field.optionsComplete === false) {
    if (isSchoolField(field)) {
      return { ...baseWithOptions, ...(field.options ? { options: field.options } : {}) };
    }
    const matchedScanned = field.options?.length ? matchChoiceOption(resolved.value, field.options) : null;
    return {
      ...baseWithOptions,
      value: matchedScanned || resolved.value,
      ...(field.options ? { options: field.options } : {}),
    };
  }

  const matched = matchChoiceOption(resolved.value, options);
  if (matched) return { ...baseWithOptions, value: matched };

  return {
    ...baseWithOptions,
    value: '',
    source: 'unresolved',
    resolvedByTier: null,
    confidence: 0,
  };
}

/** Applies the production Tier 5 choice and corporate-policy finalization. */
export function mergeTier5ResolvedField(field: ScannedField, resolved: ResolvedField, profile?: ProfileRow | null): ResolvedField {
  let aligned = alignResolvedChoice(field, resolved, getEffectiveFieldOptions(field));
  const isRequired = Boolean(field.isRequired || field.required);
  const isUrl = field.metadata?.inputType === 'url' || field.type === 'url' || /\b(?:url|website|portfolio|linkedin|github)\b/i.test(`${field.label} ${field.name}`);
  if (isUrl && isRequired && (!aligned.value || aligned.source === 'unresolved' || /^(?:https?:\/\/(?:www\.)?)?(?:n\/?a|none|null|not applicable)$/i.test(aligned.value.trim())) && profile) {
    const fallbackUrl = profile.website_url || profile.github_url || profile.linkedin_url;
    if (fallbackUrl) {
      aligned = {
        ...aligned,
        value: fallbackUrl,
        source: 'supabase',
        resolvedByTier: 1,
        confidence: 0.95,
      };
    }
  }
  aligned = enforceCorporatePolicy(field, aligned, profile);
  if (field.metadata) aligned.metadata = { ...field.metadata, ...aligned.metadata };
  if (field.options) aligned.options = field.options;
  if (field.optionsComplete !== undefined) aligned.optionsComplete = field.optionsComplete;
  return aligned;
}

function alignResolvedChoiceOrNull(field: ScannedField, value: string): string | null {
  if (field.type === 'checkbox') return value;
  if (field.type !== 'select' && field.type !== 'radio') return value;
  if (field.optionsComplete === false || isSchoolField(field)) return value;
  return matchChoiceOption(value, field.options);
}

export function resolvePreTierField(
  field: ScannedField,
  profile: ProfileRow | null,
  isRequired: boolean,
  now = new Date()
): ResolvedField | null {
  const availability = resolveAvailabilityField(field, isRequired, now);
  if (availability) return availability;

  const options = getFieldOptions(field);
  const base = {
    fieldId: field.fieldId,
    name: field.name,
    type: field.type,
    label: field.label,
    source: 'supabase' as const,
    resolvedByTier: 1 as const,
    confidence: 1.0,
    isRequired,
    ...(options ? { options } : {}),
    ...(field.optionsComplete === undefined ? {} : { optionsComplete: field.optionsComplete }),
    ...(field.metadata ? { metadata: field.metadata } : {}),
  };

  // Check Non-Negotiable Corporate Policies first
  const policyVal = matchCorporatePolicy(field, profile);
  if (policyVal !== null) {
    const finalVal = alignResolvedChoiceOrNull(field, policyVal);
    if (finalVal) return { ...base, value: finalVal };
  }

  // SMS / Text message marketing consent (Always negative / No)
  const opts = field.options || options;
  if (
    Array.isArray(opts) &&
    opts.some((opt) => /\b(?:text messages?|sms|whatsapp|consent to receiv)/i.test(opt))
  ) {
    const noOption = matchChoiceOption('No', opts);
    if (noOption) return { ...base, value: noOption };
  }

  const isOnsiteWillingness =
    /\b(?:open to working in-person|willing to work in the office|comply with onsite expectations|working onsite|onsite full-time|onsite as required|commit to the hybrid policy)\b/i.test(
      field.label
    ) ||
    // Expanded onsite/in-person/hybrid willingness patterns
    /\b(?:work from (?:our|the)(?:\s+\w+)?\s+office|in-office expectation|office-first|able to (?:work|be) (?:in|at) (?:our|the)(?:\s+\w+)?\s+office|comfortable with this schedule|confirm you are able to work|office presence|days? (?:in-?office|on-?site) (?:per week|a week|each week)|times? per week (?:in|at) (?:the|our)(?:\s+\w+)?\s+office|hybrid (?:schedule|arrangement|model|policy)|able to commute|able to report|report to (?:the|our)(?:\s+\w+)?\s+office|on-?site (?:presence|attendance|requirement)|working from (?:the|our)(?:\s+\w+)?\s+office|\d+\s*days?\s*(?:a\s*week|per\s*week|in(?:-|\s*)person|on(?:-|\s*)site)|(?:\d+|five|four|three)\s*days|willingness to work (?:in|on)|comfortable with (?:a|an)?\s*(?:hybrid|onsite|in-person)|willing to commute|willing to relocate|based in our [A-Za-z\s]+ office)\b/i.test(
      field.label
    );

  if (!isOnsiteWillingness && /^(do you|have you|are you)\b/i.test(field.label.trim())) return null;

  if (/work\.auth|authorized\.to\.work|eligible\.to\.work/i.test(field.label)) {
    const targetVal = field.type === 'checkbox' ? 'true' : 'Yes';
    const finalVal = alignResolvedChoiceOrNull(field, targetVal);
    if (!finalVal) return null;
    return { ...base, value: finalVal };
  }

  if (/currently (located|based|living|residing) in (the )?us|are you (in|based in) (the )?us|us.?based|located in (the )?united states|do you (live|reside) in (the )?us|currently located in the us/i.test(field.label) &&
    profileIndicatesUsLocation(profile)) {
    const finalVal = alignResolvedChoiceOrNull(field, 'Yes');
    if (!finalVal) return null;
    return { ...base, value: finalVal };
  }

  // Mandatory Agreements, Acknowledgements, and Policies (Always affirmative)
  if (
    /\b(?:I agree|I consent|I certify|I acknowledge|by checking|by selecting|by submitting|arbitration agreement|ai policy|application policy|read the arbitration|terms and conditions)\b/i.test(
      field.label
    )
  ) {
    if (field.type === 'checkbox') return { ...base, value: 'true' };
    // Find affirmative agreement choice option (e.g. "I will read...", "I agree", "Yes")
    const affirmativeMatch =
      field.options?.find((opt) =>
        /\b(?:i agree|i will read|agree|yes|accept|understood|acknowledge)\b/i.test(opt)
      ) || 'Yes';
    const finalVal = alignResolvedChoiceOrNull(field, affirmativeMatch);
    if (!finalVal) return null;
    return { ...base, value: finalVal };
  }

  // Onsite / In-person / Office Willingness (Always affirmative / Yes)
  if (isOnsiteWillingness) {
    if (field.type === 'checkbox') return { ...base, value: 'true' };
    const finalVal = alignResolvedChoiceOrNull(field, 'Yes');
    if (!finalVal) return null;
    return { ...base, value: finalVal };
  }

  return null;
}

function isAvailabilityDateField(field: ScannedField): boolean {
  const combined = `${field.label} ${field.name} ${field.fieldId}`;
  if (/\b(?:month|year|graduation|education|school|university|employment history)\b/i.test(combined)) {
    return false;
  }
  return /\b(?:date available to start|available to start|availability date|available date|desired start date|earliest start date|when can you start|when could you start)\b/i.test(
    combined
  ) || /^start date$/i.test(field.label.trim());
}

function formatAvailabilityDate(date: Date, format: string): string {
  const values: Record<string, string> = {
    YYYY: String(date.getUTCFullYear()),
    YY: String(date.getUTCFullYear()).slice(-2),
    MM: String(date.getUTCMonth() + 1).padStart(2, '0'),
    M: String(date.getUTCMonth() + 1),
    DD: String(date.getUTCDate()).padStart(2, '0'),
    D: String(date.getUTCDate()),
  };
  return format.replace(/YYYY|YY|MM|M|DD|D/g, (token) => values[token] || token);
}

export function resolveAvailabilityField(
  field: ScannedField,
  isRequired: boolean,
  now = new Date()
): ResolvedField | null {
  if (!isAvailabilityDateField(field)) return null;

  const options = getFieldOptions(field);
  let value: string | null = null;
  if (field.type === 'select' || field.type === 'radio') {
    if (!field.options?.length) return null;
    const weekOptions = field.options.filter((option) =>
      /\b(?:1|one)\s*(?:week|wk)\b|\bwithin\s+(?:a|one)\s+week\b/i.test(option)
    );
    if (weekOptions.length === 1) {
      value = weekOptions[0];
    } else {
      const immediateOptions = field.options
        .map((option, index) => ({ option, index }))
        .filter(({ option }) => /^immediately\b/i.test(option.trim()));
      if (immediateOptions.length === 1) {
        value = field.options[immediateOptions[0].index + 1] || null;
      }
    }
  } else if (field.type === 'text' || field.type === 'date' || field.metadata?.inputType === 'date') {
    const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 7));
    const format =
      field.metadata?.expectedDateFormat ||
      (field.type === 'date' || field.metadata?.inputType === 'date' ? 'YYYY-MM-DD' : 'MM/DD/YYYY');
    value = formatAvailabilityDate(date, format);
  }

  if (!value) return null;
  return {
    fieldId: field.fieldId,
    name: field.name,
    type: field.type,
    label: field.label,
    value,
    source: 'supabase',
    resolvedByTier: 1,
    confidence: 1,
    isRequired,
    ...(options ? { options } : {}),
    ...(field.optionsComplete === undefined ? {} : { optionsComplete: field.optionsComplete }),
    ...(field.metadata ? { metadata: field.metadata } : {}),
  };
}


export function resolveAshbySystemField(
  field: ScannedField,
  profile: ProfileRow | null,
  isRequired: boolean
): ResolvedField | null {
  const fieldId = field.fieldId || field.name || '';
  if (!fieldId.startsWith('_systemfield_')) {
    return null;
  }

  let value: string | null = null;
  if (fieldId === '_systemfield_name') {
    value = profile?.client_name || `${profile?.first_name || ''} ${profile?.last_name || ''}`.trim() || null;
  } else if (fieldId === '_systemfield_email') {
    value = profile?.company_email || profile?.email || null;
  } else if (fieldId === '_systemfield_phone') {
    value = profile?.phone || null;
  } else if (fieldId === '_systemfield_location') {
    value = profile?.location || profile?.country || null;
  } else if (fieldId === '_systemfield_resume') {
    return {
      fieldId: field.fieldId,
      name: field.name,
      type: 'file',
      label: field.label,
      value: '__FILE_UPLOAD__',
      source: 'supabase',
      resolvedByTier: 1,
      confidence: 1.0,
      isRequired,
    };
  }

  if (value) {
    return {
      fieldId: field.fieldId,
      name: field.name,
      type: field.type,
      label: field.label,
      value,
      source: 'supabase',
      resolvedByTier: 1,
      confidence: 1.0,
      isRequired,
    };
  }
  return null;
}

export function resolveStructuredEeocField(
  field: ScannedField,
  profile: ProfileRow | null,
  isRequired: boolean
): ResolvedField | null {
  const normalizedLabel = normalizeText(field.label);
  if (!/^gender$|^race$|^race and ethnicity$|^ethnicity$|^veteran|^disability|please identify your race|identify your race/i.test(normalizedLabel)) {
    return null;
  }

  const value = profile?.raw_api_payload
    ? resolveFromPayloadStructured(normalizedLabel, field.type, profile.raw_api_payload)
    : null;
  if (!value) return null;

  const options = getFieldOptions(field);
  return {
    fieldId: field.fieldId,
    name: field.name,
    type: field.type,
    label: field.label,
    value,
    source: 'supabase',
    resolvedByTier: 1,
    confidence: 1.0,
    isRequired,
    ...(options ? { options } : {}),
    ...(field.optionsComplete === undefined ? {} : { optionsComplete: field.optionsComplete }),
  };
}

/**
 * Returns a human-readable resolution source label for logging.
 */

export interface ResolutionJobContext {
  companyName?: string;
  jobTitle?: string;
  jobUrl?: string;
  role?: string;
  jobPostingLocation?: string;
  jobPostingFacts?: JobPostingFacts;
}

export interface CachedResolutionEvidence {
  profile?: ProfileRow | null;
  parsedResume?: ResumeParsedRow | null;
  qaEntries?: QABankRow[];
}

export function formatResolutionSource(resolved: ResolvedField): string {
  if (resolved.source === 'unresolved' || resolved.resolvedByTier === null) {
    return '⚪ Unresolved';
  }
  if (resolved.source === 'resume_parse' || resolved.resolvedByTier === 2) {
    return '🔵 Resume';
  }
  if (resolved.source === 'semantic' || resolved.resolvedByTier === 3) {
    return '🧠 Semantic';
  }
  if (resolved.source === 'fuzzy_match' || resolved.resolvedByTier === 4) {
    return '🟡 Fuzzy';
  }
  if (resolved.source === 'ai' || resolved.resolvedByTier === 5) {
    return '🤖 LLM';
  }
  if (resolved.source === 'supabase' || resolved.resolvedByTier === 1) {
    return '🟢 Supabase';
  }
  return `⚪ ${resolved.source}`;
}

/**
 * Returns a short resolution source key for batch summary logs.
 */
export function isResolvedApplicationSuccessful(app: CandidateJobApplication): boolean {
  if (app.status !== 'READY_FOR_REVIEW') return false;
  return !app.resolvedFields.some(
    (field) =>
      (field.isRequired || isAttachmentObligation(field)) &&
      (!field.value.trim() || field.source === 'unresolved' || field.resolvedByTier === null)
  );
}

export function resolutionSourceKey(resolved: ResolvedField): 'supabase' | 'resume' | 'semantic' | 'fuzzy' | 'llm' | 'unresolved' | 'other' {
  if (resolved.source === 'unresolved' || resolved.resolvedByTier === null) return 'unresolved';
  if (resolved.source === 'resume_parse' || resolved.resolvedByTier === 2) return 'resume';
  if (resolved.source === 'semantic' || resolved.resolvedByTier === 3) return 'semantic';
  if (resolved.source === 'fuzzy_match' || resolved.resolvedByTier === 4) return 'fuzzy';
  if (resolved.source === 'ai' || resolved.resolvedByTier === 5) return 'llm';
  if (resolved.source === 'supabase' || resolved.resolvedByTier === 1) return 'supabase';
  return 'other';
}

export interface ResolutionTelemetry {
  totalFields: number;
  tier1Hits: number;
  tier2Hits: number;
  tier3Hits: number;
  tier4Hits: number;
  tier5Hits: number;
  unresolvedCount: number;
}


/**
 * Orchestrator running the 3-tier Supabase-only waterfall resolution engine.
 */
export class AnswerResolver {
  private pendingAutoQueue: Array<{
    applywizzId: string;
    jobUrl: string;
    assignedCaEmail?: string;
  }> = [];

  /**
   * Resolves a single scanned form field through the 3-tier waterfall.
   */
  public async resolveField(
    applywizzId: string,
    field: ScannedField,
    context?: {
      profile?: ProfileRow | null;
      parsedResume?: ResumeParsedRow | null;
      qaEntries?: QABankRow[];
      jobContext?: { companyName: string; jobTitle: string };
    }
  ): Promise<ResolvedField> {
    const isRequired = Boolean(field.isRequired || field.required || field.is_required);
    if (!isRequired && !isAttachmentObligation(field)) return this.blankOptionalField(field);
    const resolved = await this.resolveFieldRaw(applywizzId, field, context);
    const aligned = alignResolvedChoice(field, resolved, getEffectiveFieldOptions(field));
    const profile = context?.profile !== undefined ? context.profile : await getProfile(applywizzId);
    return enforceCorporatePolicy(field, aligned, profile);
  }

  private blankOptionalField(field: ScannedField): ResolvedField {
    return {
      fieldId: field.fieldId,
      name: field.name,
      type: field.type,
      label: field.label,
      value: '',
      source: 'unresolved',
      resolvedByTier: null,
      confidence: 0,
      isRequired: false,
      ...(field.options ? { options: field.options } : {}),
      ...(field.optionsComplete === undefined ? {} : { optionsComplete: field.optionsComplete }),
      ...(field.metadata ? { metadata: field.metadata } : {}),
    };
  }

  private async resolveFieldRaw(
    applywizzId: string,
    field: ScannedField,
    context?: {
      profile?: ProfileRow | null;
      parsedResume?: ResumeParsedRow | null;
      qaEntries?: QABankRow[];
      jobContext?: { companyName: string; jobTitle: string };
    }
  ): Promise<ResolvedField> {
    const profile = context?.profile || (await getProfile(applywizzId));
    const jobContext = context?.jobContext || { companyName: 'Company', jobTitle: 'Position' };
    const isRequired = Boolean(field.isRequired || field.required || field.is_required);
    const resolutionField = field.optionsComplete === false ? { ...field, options: undefined } : field;

    const ashbySystem = resolveAshbySystemField(field, profile, isRequired);
    if (ashbySystem) return ashbySystem;

    const preTier = resolvePreTierField(field, profile, isRequired);
    if (preTier) return preTier;

    // Never fill cover letters under any circumstances
    if (/cover\s*letter|cover_letter/i.test(`${field.name} ${field.fieldId} ${field.label}`)) {
      return {
        fieldId: field.fieldId,
        name: field.name,
        type: field.type,
        label: field.label,
        value: '',
        source: 'supabase',
        resolvedByTier: 1,
        confidence: 1.0,
        isRequired,
      };
    }

    const structuredEeoc = resolveStructuredEeocField(resolutionField, profile, isRequired);
    if (structuredEeoc) return structuredEeoc;

    // ------------------------------------------------------------------------
    // Tier 1: Supabase Profile & Exact QA Bank
    // ------------------------------------------------------------------------
    const tier1 = await resolveTier1(applywizzId, resolutionField, profile);
    if (tier1) {
      return { ...tier1, isRequired };
    }

    // ------------------------------------------------------------------------
    // Tier 2: Resume Parse Cache / Extractor
    // ------------------------------------------------------------------------
    const parsedResume =
      context?.parsedResume !== undefined
        ? context.parsedResume
        : await getOrParseResume(applywizzId);

    const tier2 = await resolveTier2(applywizzId, resolutionField, parsedResume);
    if (tier2) {
      return { ...tier2, isRequired };
    }

    const eduDateRaw = extractEducationDateSubfield(
      field.label,
      field.name,
      field.fieldId,
      parsedResume?.structured?.education || (profile?.education as any),
      field.options
    );
    if (eduDateRaw) {
      return {
        fieldId: field.fieldId,
        name: field.name,
        type: field.type,
        label: field.label,
        value: eduDateRaw.value,
        source: 'resume_parse',
        resolvedByTier: 2,
        confidence: eduDateRaw.confidence,
        isRequired,
      };
    }

    if (isDateComponentField(field)) {
      return this.unresolvedField(field);
    }

    if (isPhoneNumberField(field) && profile?.phone) {
      const fallbackPhone = String(profile.phone).trim();
      if (/^\+?[\d\s().-]{7,25}$/.test(fallbackPhone)) {
        return {
          fieldId: field.fieldId,
          name: field.name,
          type: field.type,
          label: field.label,
          value: fallbackPhone,
          source: 'supabase',
          resolvedByTier: 1,
          confidence: 0.95,
          isRequired,
        };
      }
    }

    if (/\blinkedin\b/i.test(`${field.label} ${field.name} ${field.fieldId}`)) {
      return {
        fieldId: field.fieldId,
        name: field.name,
        type: field.type,
        label: field.label,
        value: 'N/A',
        source: 'supabase',
        resolvedByTier: 1,
        confidence: 0.95,
        isRequired,
      };
    }

    // ------------------------------------------------------------------------
    // Tier 3: Semantic Search (vector embedding match against candidate_qa_bank)
    // ------------------------------------------------------------------------
    const allowEmbedding = (context as any)?.execution?.mode !== 'shadow' && (context as any)?.execution?.mode !== 'evaluation';
    const semanticMatch = allowEmbedding
      ? await findSemanticMatch(
          field.label,
          applywizzId,
          resolutionField.type,
          resolutionField.options,
          0.82,
          profile
        )
      : null;
    if (semanticMatch) {
      const phone = isPhoneNumberField(field)
        ? resumeAnswerMatchesPhone(semanticMatch.value, parsedResume?.structured, parsedResume?.raw_text)
        : semanticMatch.value;
      if (phone) {
        return {
          fieldId: field.fieldId,
          name: field.name,
          type: field.type,
          label: field.label,
          value: phone,
          source: 'semantic',
          resolvedByTier: 3,
          confidence: semanticMatch.confidence,
          isRequired,
        };
      }
      if (!isPhoneNumberField(field)) {
        return {
          fieldId: field.fieldId,
          name: field.name,
          type: field.type,
          label: field.label,
          value: semanticMatch.value,
          source: 'semantic',
          resolvedByTier: 3,
          confidence: semanticMatch.confidence,
          isRequired,
        };
      }
    }

    // ------------------------------------------------------------------------
    // Tier 4: Fuse.js Fuzzy Match against candidate_qa_bank
    // ------------------------------------------------------------------------
    const tier4 = await resolveTier3(
      applywizzId,
      resolutionField,
      context?.qaEntries,
      profile
    );
    if (tier4) {
      if (!isUnsupportedUuidAnswer(field, tier4.value)) {
        if (isPhoneNumberField(field)) {
          const phone = resumeAnswerMatchesPhone(tier4.value, parsedResume?.structured, parsedResume?.raw_text);
          if (phone) {
            return {
              ...tier4,
              value: phone,
              resolvedByTier: 4,
              isRequired,
            };
          }
        } else {
          return {
            ...tier4,
            resolvedByTier: 4,
            isRequired,
          };
        }
      }
    }

    const policy = resolveDeterministicPolicy(field, field.intent || classifyFieldIntent(field), profile, jobContext);
    if (policy && new Set([
      'policy_deadline_none', 'policy_meta_history_no', 'policy_medical_coverage_yes',
      'policy_references_na', 'policy_referral_name_na', 'policy_intersystems_history_no',
    ]).has(policy.policyId)) {
      return {
        fieldId: field.fieldId, name: field.name, type: field.type, label: field.label,
        value: policy.value, source: 'policy', resolvedByTier: 1,
        confidence: policy.confidence, isRequired, provenance: policy.provenance,
      };
    }

    // ------------------------------------------------------------------------
    // Tier 5: Multi-provider LLM Synthesis
    // ------------------------------------------------------------------------
    if (profile) {
      const tier5 = await resolveTier5(
        applywizzId,
        field,
        profile,
        jobContext,
        parsedResume?.raw_text || ''
      );
      if (tier5 && tier5.value && tier5.value.trim().length > 0) {
        return { ...tier5, isRequired };
      }
    }

    return this.unresolvedField(field);
  }

  private unresolvedField(field: ScannedField): ResolvedField {
    const options = getFieldOptions(field);
    const corporateDefaultHint = field.corporateDefaultHint;
    return {
      fieldId: field.fieldId,
      name: field.name,
      type: field.type,
      label: field.label,
      value: '',
      source: 'unresolved',
      resolvedByTier: null,
      confidence: 0,
      isRequired: Boolean(field.isRequired),
      ...(corporateDefaultHint ? { corporateDefaultHint } : {}),
      ...(options ? { options } : {}),
      ...(field.optionsComplete === undefined ? {} : { optionsComplete: field.optionsComplete }),
      ...(field.metadata ? { metadata: field.metadata } : {}),
    };
  }

  /**
   * Pre-LLM waterfall (Tiers 1–4) used before batched Tier 5 within resolveJobApplication.
   */
  private async resolveFieldThroughTier2(
    applywizzId: string,
    field: ScannedField,
    context: {
      profile?: ProfileRow | null;
      parsedResume?: ResumeParsedRow | null;
      qaEntries?: QABankRow[];
      jobContext?: ResolutionJobContext;
      execution?: ResolutionExecution;
    }
  ): Promise<ResolvedField> {
    const resolved = await this.resolveFieldThroughTier2Raw(applywizzId, field, context);
    return alignResolvedChoice(field, resolved, getEffectiveFieldOptions(field));
  }

  private async resolveFieldThroughTier2Raw(
    applywizzId: string,
    field: ScannedField,
    context: {
      profile?: ProfileRow | null;
      parsedResume?: ResumeParsedRow | null;
      qaEntries?: QABankRow[];
      jobContext?: ResolutionJobContext;
      execution?: ResolutionExecution;
    }
  ): Promise<ResolvedField> {
    const profile = context.execution?.mode === 'evaluation'
      ? context.profile!
      : context.profile || (await getProfile(applywizzId));
    const isRequired = Boolean(field.isRequired || field.required || field.is_required);
    const resolutionField = field.optionsComplete === false ? { ...field, options: undefined } : field;
    const intent = field.intent || classifyFieldIntent(field);

    const ashbySystem = resolveAshbySystemField(field, profile, isRequired);
    if (ashbySystem) {
      return {
        ...ashbySystem,
        provenance: ashbySystem.provenance || { family: 'system', evidenceKind: 'ashby_system' },
      };
    }

    const isPolicyField =
      intent.family === 'agreement_consent' ||
      intent.family === 'workplace_preference';

    if (!isPolicyField) {
      const preTier = resolvePreTierField(field, profile, isRequired);
      if (preTier) {
        return {
          ...preTier,
          provenance: preTier.provenance || { family: intent.family, evidenceKind: 'pretier_policy' },
        };
      }
    }

    if (/cover\s*letter|cover_letter/i.test(`${field.name} ${field.fieldId} ${field.label}`)) {
      return {
        fieldId: field.fieldId,
        name: field.name,
        type: field.type,
        label: field.label,
        value: '',
        source: 'supabase',
        resolvedByTier: 1,
        confidence: 1.0,
        isRequired,
        provenance: { family: 'cover_letter', evidenceKind: 'suppressed' },
      };
    }

    const structuredEeoc = resolveStructuredEeocField(resolutionField, profile, isRequired);
    if (structuredEeoc) {
      return {
        ...structuredEeoc,
        provenance: structuredEeoc.provenance || { family: intent.family, evidenceKind: 'structured_eeoc' },
      };
    }

    const tier1 = await resolveTier1(applywizzId, resolutionField, profile, context.execution);
    if (tier1) {
      return {
        ...tier1,
        isRequired,
        provenance: tier1.provenance || { family: intent.family, evidenceKind: 'tier1_supabase' },
      };
    }

    const parsedResume =
      context.parsedResume !== undefined
        ? context.parsedResume
        : await getOrParseResume(applywizzId);

    const tier2 = await resolveTier2(applywizzId, resolutionField, parsedResume);
    if (tier2) {
      return {
        ...tier2,
        isRequired,
        provenance: tier2.provenance || { family: intent.family, evidenceKind: 'tier2_resume' },
      };
    }

    const eduDateTier2 = extractEducationDateSubfield(
      field.label,
      field.name,
      field.fieldId,
      parsedResume?.structured?.education || (profile?.education as any),
      field.options
    );
    if (eduDateTier2) {
      return {
        fieldId: field.fieldId,
        name: field.name,
        type: field.type,
        label: field.label,
        value: eduDateTier2.value,
        source: 'resume_parse',
        resolvedByTier: 2,
        confidence: eduDateTier2.confidence,
        isRequired,
        provenance: { family: intent.family, evidenceKind: 'tier2_resume' },
      };
    }

    if (isDateComponentField(field)) {
      return this.unresolvedField(field);
    }

    if (isPhoneNumberField(field) && profile?.phone) {
      const fallbackPhone = String(profile.phone).trim();
      if (/^\+?[\d\s().-]{7,25}$/.test(fallbackPhone)) {
        return {
          fieldId: field.fieldId,
          name: field.name,
          type: field.type,
          label: field.label,
          value: fallbackPhone,
          source: 'supabase',
          resolvedByTier: 1,
          confidence: 0.95,
          isRequired,
          provenance: { family: intent.family, evidenceKind: 'candidate_profile', evidenceKey: 'phone' },
        };
      }
    }

    if (/\blinkedin\b/i.test(`${field.label} ${field.name} ${field.fieldId}`)) {
      return {
        fieldId: field.fieldId,
        name: field.name,
        type: field.type,
        label: field.label,
        value: 'N/A',
        source: 'supabase',
        resolvedByTier: 1,
        confidence: 0.95,
        isRequired,
        provenance: { family: intent.family, evidenceKind: 'candidate_profile', evidenceKey: 'linkedin_url_fallback' },
      };
    }

    // ------------------------------------------------------------------------
    // Tier 3: Semantic Search (vector embedding match against candidate_qa_bank)
    // ------------------------------------------------------------------------
    const allowEmbedding = context.execution?.mode !== 'shadow' && context.execution?.mode !== 'evaluation';
    const semanticMatch = allowEmbedding
      ? await findSemanticMatch(
          field.label,
          applywizzId,
          resolutionField.type,
          resolutionField.options,
          0.82,
          profile,
          undefined,
          context.execution?.semanticSearchAdapters
        )
      : null;
    if (semanticMatch) {
      const phone = isPhoneNumberField(field)
        ? resumeAnswerMatchesPhone(semanticMatch.value, parsedResume?.structured, parsedResume?.raw_text)
        : semanticMatch.value;
      if (phone) {
        return {
          fieldId: field.fieldId,
          name: field.name,
          type: field.type,
          label: field.label,
          value: phone,
          source: 'semantic',
          resolvedByTier: 3,
          confidence: semanticMatch.confidence,
          isRequired,
          provenance: { family: intent.family, evidenceKind: 'tier3_semantic' },
        };
      }
    }

    // ------------------------------------------------------------------------
    // Tier 4: Fuse.js Fuzzy Match against candidate_qa_bank
    // ------------------------------------------------------------------------
    const tier4 = await resolveTier3(
      applywizzId,
      resolutionField,
      context.qaEntries,
      profile
    );
    if (tier4) {
      if (!isUnsupportedUuidAnswer(field, tier4.value)) {
        const phone = isPhoneNumberField(field)
          ? resumeAnswerMatchesPhone(tier4.value, parsedResume?.structured, parsedResume?.raw_text)
          : tier4.value;
        if (phone) {
          return {
            ...tier4,
            value: phone,
            resolvedByTier: 4,
            isRequired,
            provenance: { family: intent.family, evidenceKind: 'tier4_fuzzy' },
          };
        }
      }
    }

    // ------------------------------------------------------------------------
    // Immediately-pre-Tier-5 Deterministic Policy Registry
    // ------------------------------------------------------------------------
    const policy = resolveDeterministicPolicy(field, intent, profile, context.jobContext);
    if (policy) {
      return {
        fieldId: field.fieldId,
        name: field.name,
        type: field.type,
        label: field.label,
        value: policy.value,
        source: 'policy',
        resolvedByTier: 1,
        confidence: policy.confidence,
        isRequired,
        provenance: policy.provenance,
        ...(field.options ? { options: field.options } : {}),
        ...(field.optionsComplete === undefined ? {} : { optionsComplete: field.optionsComplete }),
        ...(field.metadata ? { metadata: field.metadata } : {}),
      };
    }

    return this.unresolvedField(field);
  }

  private async resolveKnownOptionalField(
    applywizzId: string,
    field: ScannedField,
    context: { profile: ProfileRow | null; parsedResume: ResumeParsedRow | null; qaEntries: QABankRow[]; execution: ResolutionExecution }
  ): Promise<ResolvedField> {
    const resolutionField = field.optionsComplete === false ? { ...field, options: undefined } : field;
    const execution: ResolutionExecution = {
      ...context.execution,
      mode: 'autobots',
      readExactQaAnswer: context.execution.readExactQaAnswer || (async (candidateId, fingerprint) => {
        if (candidateId !== applywizzId) return null;
        const answer = context.qaEntries.find((entry) => entry.question_fingerprint === fingerprint);
        return answer ? { value: answer.value, confidence: answer.confidence } : null;
      }),
    };
    const tier1 = await resolveTier1(applywizzId, resolutionField, context.profile, execution);
    if (tier1 && tier1.source === 'supabase' && tier1.resolvedByTier === 1) {
      const aligned = alignResolvedChoice(field, tier1, getEffectiveFieldOptions(field));
      if (aligned.value.trim()) return aligned;
    }
    const tier2 = await resolveTier2(applywizzId, resolutionField, context.parsedResume);
    if (tier2) {
      const aligned = alignResolvedChoice(field, tier2, getEffectiveFieldOptions(field));
      if (aligned.value.trim()) return aligned;
    }
    return this.blankOptionalField(field);
  }

  public async resolveFormFields(
    applywizzId: string,
    fields: ScannedField[],
    jobContext: ResolutionJobContext,
    evidence?: CachedResolutionEvidence,
    execution: ResolutionExecution = { mode: 'live' }
  ): Promise<ResolvedField[]> {
    if (
      execution.mode === 'evaluation' &&
      (evidence?.profile === undefined ||
        evidence.parsedResume === undefined ||
        evidence.qaEntries === undefined ||
        !execution.readExactQaAnswer ||
        !execution.semanticSearchAdapters)
    ) {
      throw new Error('Read-only evaluation requires explicit profile, cached resume, QA, exact-answer, and semantic-search adapters.');
    }

    const profile = evidence?.profile !== undefined ? evidence.profile : await getProfile(applywizzId);
    const hasRequiredFields = fields.some(
      (field) => Boolean(field.isRequired || field.required || field.is_required) || isAttachmentObligation(field)
    );
    const hasKnownOnlyOptional = execution.optionalPolicy === 'known-only' && fields.some((field) => !Boolean(field.isRequired || field.required || field.is_required) && !isAttachmentObligation(field));
    const needsCandidateEvidence = hasRequiredFields || hasKnownOnlyOptional;
    const parsedResume =
      evidence?.parsedResume !== undefined
        ? evidence.parsedResume
        : needsCandidateEvidence
        ? await getOrParseResume(applywizzId)
        : null;
    const qaEntries =
      evidence?.qaEntries !== undefined
        ? evidence.qaEntries
        : needsCandidateEvidence
        ? await findAnswersByCandidate(applywizzId)
        : [];

    const resolvedFields: ResolvedField[] = [];
    const tier5Pending: ScannedField[] = [];
    const tier5Slots: number[] = [];
    const resolutionContext = {
      profile,
      parsedResume,
      qaEntries,
      jobContext: {
        companyName: jobContext.companyName || 'Company',
        jobTitle: jobContext.jobTitle || 'Position',
        jobUrl: jobContext.jobUrl,
        jobPostingLocation: jobContext.jobPostingLocation || (jobContext as any).postingLocation,
        jobPostingFacts: jobContext.jobPostingFacts || (jobContext as any).postingFacts,
      },
      execution,
    };

    for (const field of fields) {
      const isRequired = Boolean(field.isRequired || field.required || field.is_required);
      if (!isRequired && !isAttachmentObligation(field)) {
        resolvedFields.push(execution.optionalPolicy === 'known-only'
          ? await this.resolveKnownOptionalField(applywizzId, field, { profile, parsedResume, qaEntries, execution })
          : this.blankOptionalField(field));
        continue;
      }

      const intent = field.intent || classifyFieldIntent(field);
      const classifiedField = { ...field, intent };

      const resolved = await this.resolveFieldThroughTier2(applywizzId, classifiedField, resolutionContext);

      if (resolved.source === 'unresolved') {
        if (execution.mode === 'shadow') {
          const shadowResolved: ResolvedField = {
            ...resolved,
            isRequired,
            provenance: {
              family: intent.family,
              evidenceKind: 'tier5_required',
            },
          };
          resolvedFields.push(shadowResolved);
          if (execution.recordDecision) {
            execution.recordDecision({
              fieldId: field.fieldId,
              name: field.name,
              label: field.label,
              intent,
              outcome: 'tier5_required',
            });
          }
        } else {
          resolvedFields.push(resolved);
          if (profile) {
            tier5Slots.push(resolvedFields.length - 1);
            tier5Pending.push(classifiedField);
          }
        }
      } else {
        resolvedFields.push(resolved);
      }
    }

    if ((execution.mode === 'live' || execution.mode === 'autobots') && tier5Pending.length > 0 && profile) {
      const resumeText = parsedResume?.raw_text || '';
      const jobDescription = '';
      const effectiveJobContext = {
        companyName: jobContext.companyName || 'Company',
        jobTitle: jobContext.jobTitle || 'Position',
        jobUrl: jobContext.jobUrl,
        role: jobContext.jobTitle || 'Position',
      };

      for (let offset = 0; offset < tier5Pending.length; offset += TIER5_BATCH_CHUNK_SIZE) {
        throwIfPipelineAborted('Answer resolution');
        const chunkFields = tier5Pending.slice(offset, offset + TIER5_BATCH_CHUNK_SIZE);
        const chunkSlots = tier5Slots.slice(offset, offset + TIER5_BATCH_CHUNK_SIZE);
        if (chunkFields.length === 0) continue;

        const batchResults = execution.resolveRequiredTier5
          ? await execution.resolveRequiredTier5({ applywizzId, fields: chunkFields, profile, jobContext: effectiveJobContext, resumeText, jobDescription })
          : await resolveTier5Batch(applywizzId, chunkFields, profile, effectiveJobContext, resumeText, jobDescription);

        for (let i = 0; i < chunkFields.length; i++) {
          const tier5 = batchResults[i];
          const chunkField = chunkFields[i];
          if (tier5 && tier5.value && tier5.value.trim().length > 0) {
            const alignedTier5 = alignResolvedChoice(
              chunkField,
              tier5,
              getEffectiveFieldOptions(chunkField)
            );
            alignedTier5.provenance = {
              family: (chunkField.intent || classifyFieldIntent(chunkField)).family,
              evidenceKind: 'tier5_ai',
            };
            resolvedFields[chunkSlots[i]] = alignedTier5;
          }
        }
      }
    }

    for (let i = 0; i < fields.length; i++) {
      const field = fields[i];
      let resolved = resolvedFields[i];
      if (resolved) {
        if (resolved.isRequired || isAttachmentObligation(field)) resolved = enforceCorporatePolicy(field, resolved, profile);
        if (field.metadata) resolved.metadata = { ...field.metadata, ...resolved.metadata };
        if (field.options) resolved.options = field.options;
        if (field.optionsComplete !== undefined) {
          resolved.optionsComplete = field.optionsComplete;
        }
        resolvedFields[i] = resolved;
      }
    }

    return resolvedFields;
  }

  public async resolveJobApplication(
    applywizzId: string,
    template: ScannedJobTemplate,
    options: { deferTier5?: boolean } = {},
  ): Promise<CandidateJobApplication> {
    const profile = await getProfile(applywizzId);
    const hasRequiredFields =
      template.fields?.some((field) => Boolean(field.isRequired || field.required || field.is_required)) ?? false;
    const parsedResume = hasRequiredFields ? await getOrParseResume(applywizzId) : null;
    const qaEntries = hasRequiredFields ? await findAnswersByCandidate(applywizzId) : [];

    const candidateName = profile?.client_name || applywizzId;
    const jobContext = {
      companyName: template.companyName || 'Company',
      jobTitle: template.jobTitle || 'Position',
      jobUrl: template.jobUrl,
      role: template.jobTitle || 'Position',
    };

    if (template.isExpired || !template.fields || template.fields.length === 0) {
      return {
        applywizzId,
        candidateName,
        jobUrl: template.jobUrl,
        companyName: template.companyName || '',
        jobTitle: template.jobTitle || '',
        status: 'EXPIRED',
        resolvedFields: [],
        assignedCaEmail: profile?.ca_email || null,
      ats: template.ats ?? atsFromUrl(template.jobUrl),
      };
    }

    const resolvedFields: ResolvedField[] = [];
    const verbose = !isPipelineCompactLogging();
    if (verbose) {
      log.info(
        `\n[Answer Resolver] 👤 Resolving [${candidateName}] for "${template.jobTitle}" at "${template.companyName}" (${template.fields.length} questions)...`
      );
    }

    const tier5Pending: ScannedField[] = [];
    const tier5Slots: number[] = [];

    for (const field of template.fields) {
      if (!Boolean(field.isRequired || field.required || field.is_required) && !isAttachmentObligation(field)) {
        resolvedFields.push(this.blankOptionalField(field));
        continue;
      }
      const resolved = await this.resolveFieldThroughTier2(applywizzId, field, {
        profile,
        parsedResume,
        qaEntries,
        jobContext,
      });
      resolvedFields.push(resolved);

      if (resolved.source === 'unresolved') {
        if (profile) {
          tier5Slots.push(resolvedFields.length - 1);
          tier5Pending.push(field);
        }
      }
    }

    const resumeText = parsedResume?.raw_text || '';
    const jobDescription = '';

    for (let offset = 0; !options.deferTier5 && offset < tier5Pending.length; offset += TIER5_BATCH_CHUNK_SIZE) {
      throwIfPipelineAborted('Answer resolution');
      const chunkFields = tier5Pending.slice(offset, offset + TIER5_BATCH_CHUNK_SIZE);
      const chunkSlots = tier5Slots.slice(offset, offset + TIER5_BATCH_CHUNK_SIZE);
      if (!profile || chunkFields.length === 0) continue;

      const batchResults = await resolveTier5Batch(
        applywizzId,
        chunkFields,
        profile,
        jobContext,
        resumeText,
        jobDescription
      );

      for (let i = 0; i < chunkFields.length; i++) {
        const tier5 = batchResults[i];
        if (tier5 && tier5.value && tier5.value.trim().length > 0) {
          const alignedTier5 = alignResolvedChoice(
            chunkFields[i],
            tier5,
            getEffectiveFieldOptions(chunkFields[i])
          );
          resolvedFields[chunkSlots[i]] = alignedTier5;
        }
      }
    }

    // Ensure every resolved field retains choice metadata and satisfies corporate policies
    for (let i = 0; i < template.fields.length; i++) {
      const field = template.fields[i];
      let resolved = resolvedFields[i];
      if (resolved) {
        if (resolved.isRequired || isAttachmentObligation(field)) resolved = enforceCorporatePolicy(field, resolved, profile);
        if (field.metadata) resolved.metadata = { ...field.metadata, ...resolved.metadata };
        if (field.options) resolved.options = field.options;
        if (field.optionsComplete !== undefined) {
          resolved.optionsComplete = field.optionsComplete;
        }
        resolvedFields[i] = resolved;
      }
    }

    return {
      applywizzId,
      candidateName,
      jobUrl: template.jobUrl,
      companyName: template.companyName || '',
      jobTitle: template.jobTitle || '',
      status: 'READY_FOR_REVIEW' as ApplicationStatus,
      resolvedFields,
      assignedCaEmail: profile?.ca_email || null,
    };
  }

  /**
   * Batch resolves candidate segments against scanned job templates.
   */
  public async resolveAllApplications(
    segments: CandidateSegment[],
    templates: ScannedJobTemplate[],
    options?: {
      onFilteredApplication?: (
        application: IngestFilterApplication,
        reason: 'excluded_company' | 'latest_employer' | 'filtered_out'
      ) => void;
      progressTracker?: ResolverProgressTracker;
      onProgress?: ResolverProgressCallback;
    }
  ): Promise<CandidateJobApplication[]> {
    this.pendingAutoQueue = [];
    const tracker = options?.progressTracker ?? new ResolverProgressTracker({ onProgress: options?.onProgress });
    const templateMap = new Map<string, ScannedJobTemplate>();
    for (const t of templates) {
      templateMap.set(t.jobUrl, t);
    }

    const eligibleSegments = segments.filter((seg) => {
      if (seg.profile && (seg.profile as any).zoho_connected === false) {
        log.info(
          `[Answer Resolver] ⛔ Skipping candidate ${seg.applywizzId} from resolution (zoho_connected is false)`
        );
        return false;
      }
      return true;
    });

    const applications: CandidateJobApplication[] = [];
    let totalPairs = 0;

    for (const seg of eligibleSegments) {
      totalPairs += seg.jobs.length;
    }

    const poolSize = Math.max(1, Math.min(20, config.RESOLVER_WORKER_POOL_SIZE));
    const compact = isPipelineCompactLogging();

    resetSessionLlmMetrics();
    log.info(
      `[Answer Resolver] 🚀 Starting resolution for ${segments.length} candidates (${totalPairs} job assignments, workers: ${poolSize})`
    );

    // Pre-resolve shortlinks if any
    const shortlinksToResolve = new Set<string>();
    for (const seg of eligibleSegments) {
      for (const job of seg.jobs) {
        if (job.rawUrl && job.rawUrl.includes('grnh.se')) shortlinksToResolve.add(job.rawUrl);
        if (job.canonicalUrl && job.canonicalUrl.includes('grnh.se')) shortlinksToResolve.add(job.canonicalUrl);
      }
    }

    if (shortlinksToResolve.size > 0) {
      await resolveShortlinksBatch(Array.from(shortlinksToResolve), 50);
    }

    type ResolveJobTask = { seg: CandidateSegment; job: CandidateSegment['jobs'][number] };
    const tasks: ResolveJobTask[] = [];
    for (const seg of eligibleSegments) {
      for (const job of seg.jobs) {
        tasks.push({ seg, job });
      }
    }

    tracker.startTier14(tasks.length);

    const segStats = new Map<
      string,
      { successful: number; unsuccessful: number; noTemplate: number; failed: number; total: number }
    >();
    for (const seg of eligibleSegments) {
      segStats.set(seg.applywizzId, {
        successful: 0,
        unsuccessful: 0,
        noTemplate: 0,
        failed: 0,
        total: seg.jobs.length,
      });
    }

    let nextTaskIndex = 0;
    let resolvedCount = 0;
    let totalSuccessful = 0;
    let totalUnsuccessful = 0;
    let autoQueuedApplications = 0;
    let readyForReviewApplications = 0;
    let filteredOutApplications = 0;
    const noTemplateLoggedUrls = new Set<string>();

    const preparedApplications = new Map<number, CandidateJobApplication>();
    const failedPreparations = new Set<number>();
    const ingestTier5Work: IngestTier5Work[] = [];
    let prepareTaskIndex = 0;
    const prepareResolveTask = async (): Promise<void> => {
      while (true) {
        const taskIndex = prepareTaskIndex++;
        if (taskIndex >= tasks.length) return;
        const { seg, job } = tasks[taskIndex];
        let canonical = job.canonicalUrl || job.rawUrl;
        if (canonical.includes('grnh.se')) canonical = await resolveShortlink(canonical);
        const template = templateMap.get(canonical) || templateMap.get(job.canonicalUrl) || templateMap.get(job.rawUrl) ||
          Array.from(templateMap.values()).find((t) => t.jobUrl.includes(canonical) || canonical.includes(t.jobUrl));
        if (!template || hasSecurityClearanceQuestion(template) || getApplicationExclusionReasons(seg.profile, template.companyName || '').length > 0) {
          tracker.updateTier14({ completedDelta: 1, skippedDelta: 1 });
          continue;
        }
        try {
          const app = await this.resolveJobApplication(seg.applywizzId, template, { deferTier5: true });
          preparedApplications.set(taskIndex, app);
          if (app.status === 'EXPIRED' || !app.resolvedFields.length) {
            tracker.updateTier14({ completedDelta: 1, skippedDelta: 1 });
            continue;
          }
          const profile = await getProfile(seg.applywizzId);
          if (!profile) {
            tracker.updateTier14({ completedDelta: 1, skippedDelta: 1 });
            continue;
          }
          const parsedResume = await getOrParseResume(seg.applywizzId);
          let appTier5Count = 0;
          for (let index = 0; index < template.fields.length; index++) {
            const scannedField = template.fields[index];
            const field = {
              ...scannedField,
              isRequired: Boolean(scannedField.isRequired || scannedField.required || scannedField.is_required),
            };
            const original = app.resolvedFields[index];
            const creative = classifyTier5Question(field) === 'creative';
            if (!original || original.source !== 'unresolved' || (!original.isRequired && !isAttachmentObligation(field) && !creative)) continue;
            appTier5Count++;
            const fieldKey = `${seg.applywizzId.trim().toUpperCase()}|${template.jobUrl}|${generateFingerprint(field.label, field.type)}|${field.fieldId}|${index}`;
            ingestTier5Work.push({
              candidateId: seg.applywizzId,
              jobUrl: template.jobUrl,
              fieldKey,
              field,
              original,
              profile,
              resumeText: parsedResume?.raw_text || '',
              jobTitle: template.jobTitle || 'Position',
              companyName: template.companyName || 'Company',
              jobPostingFacts: template.jobPostingFacts,
              questionFingerprint: generateFingerprint(field.label, field.type),
            });
          }
          const fieldsResolved = app.resolvedFields.filter((f) => f && f.source !== 'unresolved' && f.value).length;
          tracker.updateTier14({
            completedDelta: 1,
            fieldsResolvedDelta: fieldsResolved,
            tier5EscapedDelta: appTier5Count,
          });
        } catch (error: any) {
          failedPreparations.add(taskIndex);
          tracker.updateTier14({ completedDelta: 1, skippedDelta: 1 });
          if (!compact) log.warn(`[Answer Resolver] Tier 1-4 preparation failed for ${seg.applywizzId}: ${error?.message || error}`);
        }
      }
    };
    await Promise.all(Array.from({ length: poolSize }, () => prepareResolveTask()));
    tracker.completeTier14();

    if (ingestTier5Work.length) {
      tracker.startTier5Stage('haiku', ingestTier5Work.length);
      const runKey = `ingest-${generateFingerprint(ingestTier5Work.map((item) => item.fieldKey).sort().join('\n'), 'tier5')}`;
      const tier5Results = await resolveIngestTier5(
        ingestTier5Work,
        createIngestTier5Stages(runKey, undefined, undefined, (update) => tracker.updateTier5Batch(update))
      );
      const workByKey = new Map(ingestTier5Work.map((item) => [item.fieldKey, item]));
      for (const [taskIndex, app] of preparedApplications) {
        const { seg, job } = tasks[taskIndex];
        if (failedPreparations.has(taskIndex)) continue;
        const canonical = job.canonicalUrl || job.rawUrl;
        const template = templateMap.get(canonical) || Array.from(templateMap.values()).find((t) => t.jobUrl === app.jobUrl);
        if (!template) continue;
        for (let index = 0; index < template.fields.length; index++) {
          const field = template.fields[index];
          const key = `${seg.applywizzId.trim().toUpperCase()}|${template.jobUrl}|${generateFingerprint(field.label, field.type)}|${field.fieldId}|${index}`;
          const resolved = tier5Results.get(key);
          if (!resolved) continue;
          app.resolvedFields[index] = mergeTier5ResolvedField(field, resolved);
        }
      }
      for (const key of tier5Results.keys()) if (!workByKey.has(key)) throw new Error(`Tier 5 returned a stale application field key: ${key}`);
    }


    const processResolveTask = async (): Promise<void> => {
      while (true) {
        throwIfPipelineAborted('Answer resolution');
        const taskIndex = nextTaskIndex++;
        if (taskIndex >= tasks.length) break;

        const { seg, job } = tasks[taskIndex];
        const stats = segStats.get(seg.applywizzId)!;

        let canonical = job.canonicalUrl || job.rawUrl;
        if (canonical.includes('grnh.se')) {
          canonical = await resolveShortlink(canonical);
        }

        const template =
          templateMap.get(canonical) ||
          templateMap.get(job.canonicalUrl) ||
          templateMap.get(job.rawUrl) ||
          Array.from(templateMap.values()).find(
            (t) => t.jobUrl.includes(canonical) || canonical.includes(t.jobUrl)
          );

        const persistJobUrl = job.canonicalUrl || job.rawUrl || template?.jobUrl || '';

        if (!template) {
          stats.noTemplate++;
          if (!noTemplateLoggedUrls.has(persistJobUrl)) {
            noTemplateLoggedUrls.add(persistJobUrl);
            log.info(
              `[Resolver] ⏭️ Skipping candidate_applications upsert for ${seg.applywizzId} ${persistJobUrl} — no scan template`
            );
          }
          continue;
        }

        if (hasSecurityClearanceQuestion(template)) {
          log.info(
            `[Resolver] ⏭️ Skipping ${seg.applywizzId} ${persistJobUrl} — security clearance question`
          );
          continue;
        }

        const exclusionReasons = getApplicationExclusionReasons(seg.profile, template.companyName || '');
        if (exclusionReasons.length > 0) {
          for (const reason of exclusionReasons) {
            options?.onFilteredApplication?.(
              { applywizzId: seg.applywizzId, jobUrl: persistJobUrl },
              reason
            );
          }
          log.info(
            `[Resolver] ⏭️ Skipping ${seg.applywizzId} ${persistJobUrl} — company exclusion (${exclusionReasons.join(', ')})`
          );
          continue;
        }

        const questionCount = template.fields?.length || 0;

        if (failedPreparations.has(taskIndex) || !preparedApplications.has(taskIndex)) {
          stats.failed++;
          continue;
        }

        let app: CandidateJobApplication;
        try {
          app = preparedApplications.get(taskIndex)!;
        } catch (resolveErr: any) {
          if (isMissingTableError(resolveErr)) {
            haltWithDevAlert(
              'Migration',
              'required migration not applied (e.g. missing table error)',
              resolveErr
            );
          }
          if (isSupabaseConnectionError(resolveErr)) {
            haltWithDevAlert(
              'Supabase',
              'Supabase connection failure — bad credentials, unreachable, or empty key probe',
              resolveErr
            );
          }
          stats.failed++;
          if (!compact) {
            log.warn(
              `[Answer Resolver] ⚠️ Failed to resolve ${seg.applywizzId} ${persistJobUrl}: ${resolveErr.message}`
            );
          }
          continue;
        }

        if (isResolvedApplicationSuccessful(app)) {
          stats.successful++;
          totalSuccessful++;
        } else {
          stats.unsuccessful++;
          totalUnsuccessful++;
        }

        applications.push(app);
        resolvedCount++;

        if (app.status === 'EXPIRED' || template.isExpired) {
          log.info(
            `[Resolver] ⏭️ Skipping candidate_applications upsert for ${seg.applywizzId} ${persistJobUrl} — job expired or scan failed`
          );
        } else if (!hasAnyNonEmptyResolvedField(app.resolvedFields)) {
          log.info(
            `[Resolver] ⏭️ Skipping candidate_applications upsert for ${seg.applywizzId} ${persistJobUrl} — no fields resolved`
          );
        } else {
          try {
            const assignedCaEmail =
              app.assignedCaEmail || (seg as any).assignedCaEmail || seg.profile?.ca_email || null;
            const taskId = job.taskId || app.taskId || null;
            const existing = taskId
              ? await getApplicationByTaskId(taskId)
              : await getApplicationByCandidateAndJob(app.applywizzId, persistJobUrl);
            app.resolvedFields = preserveNewerAuthoritativeAnswers(
              app.resolvedFields,
              (existing as any)?.resolved_fields,
            );
            const shouldFilterOut = applicationShouldBeFilteredOut(app.resolvedFields);
            const needsReview = applicationNeedsOperatorReview(app.resolvedFields);
            const existingStatus = existing?.status;
            const canAutoEnqueue =
              !shouldFilterOut &&
              !needsReview &&
              (!existingStatus || RESOLVE_AUTO_ENQUEUE_ELIGIBLE.has(existingStatus));

            const initialStatus: ApplicationStatus = shouldFilterOut
              ? 'FILTERED_OUT'
              : 'READY_FOR_REVIEW';

            const persistedApplication = await upsertApplication({
              task_id: taskId,
              applywizz_id: app.applywizzId,
              job_url: persistJobUrl,
              company_name: app.companyName,
              job_title: app.jobTitle,
              resolved_fields: app.resolvedFields,
              csv_job_score: parseScoreFromJob(job.score),
              field_count: questionCount,
              assigned_ca_email: assignedCaEmail,
              status: initialStatus,
              ats: app.ats ?? atsFromUrl(persistJobUrl),
            });

            if (persistedApplication.id) {
              const aiFields = (app.resolvedFields || []).filter(
                (f) => f && f.source === 'ai' && typeof f.value === 'string' && f.value.trim().length > 0
              );
              if (aiFields.length > 0) {
                try {
                  const proposals: AiReviewProposalItem[] = aiFields.map((f) => ({
                    fieldKey: f.tier5Provenance?.fieldKey || generateFingerprint(f.label, f.type),
                    questionLabel: f.label,
                    fieldType: f.type,
                    options: f.options,
                    aiValue: f.value.trim(),
                    aiConfidence: f.confidence,
                    aiModel: f.tier5Provenance?.winningModel || 'claude-3-5-haiku-20241022',
                    tier5Provenance: f.tier5Provenance || null,
                  }));

                  await recordAiReviewProposals({
                    applicationId: persistedApplication.id,
                    resolutionRevision: 1,
                    applywizzId: app.applywizzId,
                    candidateName: app.candidateName || seg.profile?.clientName,
                    proposals,
                  });
                } catch (reviewErr: any) {
                  log.warn(
                    `[Answer Resolver] Failed to record AI review proposals for app ${persistedApplication.id}: ${reviewErr?.message || reviewErr}`
                  );
                }
              }
            }
            if (persistedApplication.id && persistedApplication.status !== 'FILTERED_OUT') {
              wsManager.broadcast({
                type: 'APPLICATION_UPSERTED',
                appId: persistedApplication.id,
                timestamp: new Date().toISOString(),
              });
            }

            if (shouldFilterOut) {
              filteredOutApplications++;
              options?.onFilteredApplication?.(
                { applywizzId: app.applywizzId, jobUrl: persistJobUrl },
                'filtered_out'
              );
              const aiCount = countRequiredAiFields(app.resolvedFields);
              const unresCount = countUnresolvedRequiredFields(app.resolvedFields);
              log.debug(
                `[Answer Resolver] 🚫 Filtered out ${app.applywizzId} ${persistJobUrl} (ai_count=${aiCount} unresolved_required=${unresCount} > 3)`
              );
            } else if (canAutoEnqueue) {
              autoQueuedApplications++;
              this.pendingAutoQueue.push({
                applywizzId: app.applywizzId,
                jobUrl: persistJobUrl,
                assignedCaEmail: assignedCaEmail || undefined,
              });
              log.debug(
                `[Answer Resolver] Marked for post-ingest auto-queue: ${app.applywizzId} ${persistJobUrl} (no required AI/unresolved fields)`
              );
            } else if (persistedApplication.status === 'READY_FOR_REVIEW') {
              readyForReviewApplications++;
            }

            log.debug(
              `[Answer Resolver] Application resolved: ${app.applywizzId} [${persistJobUrl}] - ${app.companyName || 'Unknown'} (${questionCount} questions, status: ${persistedApplication.status})`
            );

            if (resolvedCount % 25 === 0 || resolvedCount === tasks.length) {
              const unresolvedOrFailed = totalUnsuccessful + stats.failed;
              log.info(
                `[Answer Resolver] Progress: ${resolvedCount}/${tasks.length} resolved | Success: ${totalSuccessful}, Unresolved/Failed: ${unresolvedOrFailed}`
              );
            }
          } catch (dbErr: any) {
            if (isMissingTableError(dbErr)) {
              haltWithDevAlert(
                'Migration',
                'required migration not applied (e.g. missing table error)',
                dbErr
              );
            }
            if (isSupabaseConnectionError(dbErr)) {
              haltWithDevAlert(
                'Supabase',
                'Supabase connection failure — bad credentials, unreachable, or empty key probe',
                dbErr
              );
            }
            log.warn(`[Answer Resolver] ⚠️ Could not upsert candidate_applications: ${dbErr.message}`);
            const { emitFailureDiagnostic } = await import('../utils/failureDiagnostics.js');
            await emitFailureDiagnostic({
              category: 'RESOLVE_APPLICATION_PERSIST',
              stage: 'application_persistence',
              reason: `Failed to persist candidate application: ${dbErr.message}`,
              error: dbErr,
              applywizzId: app.applywizzId,
              jobUrl: persistJobUrl,
              isTerminal: false,
              isRetryable: true,
            }).catch(() => {});
          }
        }

      }
    };

    await Promise.all(Array.from({ length: poolSize }, () => processResolveTask()));

    let fullyResolvedApps = 0;
    let notFullyResolvedApps = 0;
    let expiredApps = 0;
    for (const app of applications) {
      if (app.status === 'EXPIRED') {
        expiredApps++;
      } else if (isResolvedApplicationSuccessful(app)) {
        fullyResolvedApps++;
      } else {
        notFullyResolvedApps++;
      }
    }

    const sessionMetrics = getSessionLlmMetrics();
    log.info(
      `[Answer Resolver] ✅ Resolution complete: ${applications.length} applications processed ` +
        `(${fullyResolvedApps} fully resolved, ${notFullyResolvedApps} not fully resolved, ${expiredApps} expired excluded from completion). ` +
        `AI Token Cost: $${sessionMetrics.cost.toFixed(6)} (${sessionMetrics.promptTokens + sessionMetrics.completionTokens} tokens)`
    );

    tracker.finish();

    return applications;
  }

  public getPendingAutoQueue(): Array<{ applywizzId: string; jobUrl: string; assignedCaEmail?: string }> {
    return [...this.pendingAutoQueue];
  }

  public getPendingAutoQueueCount(): number {
    return this.pendingAutoQueue.length;
  }

  public async flushPendingAutoQueue(): Promise<number> {
    const queue = [...this.pendingAutoQueue];
    this.pendingAutoQueue = [];
    let enqueuedCount = 0;
    for (const item of queue) {
      try {
        await enqueueApplication(item.applywizzId, {
          jobUrl: item.jobUrl,
          assignedCaEmail: item.assignedCaEmail,
        });
        enqueuedCount++;
        log.info(
          `[Answer Resolver] Auto-queued ${item.applywizzId} ${item.jobUrl} (post-ingest flush)`
        );
      } catch (enqueueErr: any) {
        log.warn(
          `[Answer Resolver] ⚠️ Post-ingest auto-enqueue skipped for ${item.applywizzId} ${item.jobUrl}: ${enqueueErr?.message || enqueueErr}`
        );
      }
    }
    return enqueuedCount;
  }
}

/**
 * Serializes resolved applications to disk.
 */
export async function exportResolvedApplications(
  applications: CandidateJobApplication[],
  outputDir: string = config.OUTPUT_DIR
): Promise<string> {
  const resolvedDir = path.resolve(process.cwd(), outputDir);

  if (!fs.existsSync(resolvedDir)) {
    fs.mkdirSync(resolvedDir, { recursive: true });
  }

  const jsonPath = path.join(resolvedDir, 'resolved_applications.json');
  const serialized = JSON.stringify(applications, null, 2);

  await fs.promises.writeFile(jsonPath, serialized, 'utf-8');
  return jsonPath;
}

/**
 * Convenience helper to resolve an array of fields.
 */
export async function resolveFields(
  applywizzId: string,
  fields: ScannedField[],
  jobContext?: { companyName: string; jobTitle: string }
): Promise<{ resolvedFields: ResolvedField[]; telemetry: ResolutionTelemetry }> {
  const resolver = new AnswerResolver();
  const profile = await getProfile(applywizzId);
  const hasRequiredFields = fields.some((field) => Boolean(field.isRequired || field.required || field.is_required));
  const parsedResume = hasRequiredFields ? await getOrParseResume(applywizzId) : null;
  const qaEntries = hasRequiredFields ? await findAnswersByCandidate(applywizzId) : [];

  const resolvedFields: ResolvedField[] = [];
  const telemetry: ResolutionTelemetry = {
    totalFields: fields.length,
    tier1Hits: 0,
    tier2Hits: 0,
    tier3Hits: 0,
    tier4Hits: 0,
    tier5Hits: 0,
    unresolvedCount: 0,
  };

  for (const field of fields) {
    const res = await resolver.resolveField(applywizzId, field, {
      profile,
      parsedResume,
      qaEntries,
      jobContext,
    });
    resolvedFields.push(res);

    switch (res.resolvedByTier) {
      case 1:
        telemetry.tier1Hits++;
        break;
      case 2:
        telemetry.tier2Hits++;
        break;
      case 3:
        telemetry.tier3Hits++;
        break;
      case 4:
        telemetry.tier4Hits++;
        break;
      case 5:
        telemetry.tier5Hits++;
        break;
      default:
        telemetry.unresolvedCount++;
        break;
    }
  }

  return { resolvedFields, telemetry };
}

export default AnswerResolver;
